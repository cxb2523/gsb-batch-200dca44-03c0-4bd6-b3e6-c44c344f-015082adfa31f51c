import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  Sparkles,
  Send,
  Loader2,
  AlertCircle,
  Download,
  Bot,
  User,
  Database,
  ShieldCheck,
  RotateCcw,
  X,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { Card, CardContent } from "@/components/ui/card"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import {
  readAllParquetRows,
  streamParquetRows,
  type ParquetData,
  type ParquetSource,
} from "@/lib/parquet"
import {
  buildAnswerPrompt,
  buildSystemPrompt,
  createStreamingAggregator,
  executePlan,
  formatCell,
  normalizePlan,
  parsePlanResponse,
  planResponseSchema,
  planToSql,
  suggestQuestions,
  PlanError,
  type QueryPlan,
  type QueryResult,
  type Row,
} from "@/lib/query-plan"
import {
  createSession,
  describeModelStatus,
  getModelStatus,
  promptStreamingText,
  type ModelStatus,
} from "@/lib/prompt-api"

interface ChatPanelProps {
  data: ParquetData
  source: ParquetSource
  fileName: string
}

type AssistantStatus = "planning" | "running" | "answering" | "done" | "error"

interface UserMessage {
  id: number
  role: "user"
  text: string
}

interface AssistantMessage {
  id: number
  role: "assistant"
  status: AssistantStatus
  explanation?: string
  sql?: string
  result?: QueryResult
  /** Rows that actually fed the calculation vs. rows in the file. */
  coverage?: { scanned: number; total: number }
  /** Batch progress while an aggregate query streams over the file. */
  progress?: { loaded: number; total: number }
  answer?: string
  error?: string
}

type ChatMessage = UserMessage | AssistantMessage

interface RowsState {
  status: "loading" | "ready" | "error"
  rows: Row[]
  loaded: number
  total: number
  complete: boolean
  error?: string
}

/** Rows kept in memory for querying. Beyond this the answer says "first N rows". */
const MAX_QUERY_ROWS = 100_000
/** Result rows rendered in the chat (the full result is still used for the answer). */
const MAX_DISPLAY_ROWS = 50

let nextId = 1

export function ChatPanel({ data, source, fileName }: ChatPanelProps) {
  const [modelStatus, setModelStatus] = useState<ModelStatus | "checking">("checking")
  const [downloadProgress, setDownloadProgress] = useState<number | null>(null)
  const [rowsState, setRowsState] = useState<RowsState>({
    status: "loading",
    rows: data.rows,
    loaded: data.rows.length,
    total: data.metadata.numRows,
    complete: !data.hasMore,
  })
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [input, setInput] = useState("")
  const [busy, setBusy] = useState(false)
  const [streaming, setStreaming] = useState(false)

  const sessionRef = useRef<LanguageModelSession | null>(null)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const queryAbortRef = useRef<AbortController | null>(null)

  const columns = data.columns
  const suggestions = useMemo(() => suggestQuestions(data.metadata.schema), [data.metadata.schema])

  // --- Model availability -------------------------------------------------
  useEffect(() => {
    let cancelled = false
    getModelStatus().then((status) => {
      if (!cancelled) setModelStatus(status)
    })
    return () => {
      cancelled = true
    }
  }, [])

  // Destroy the on-device session when the panel goes away, and stop any
  // in-flight streaming query (releasing its file handle).
  useEffect(() => {
    return () => {
      queryAbortRef.current?.abort()
      queryAbortRef.current = null
      sessionRef.current?.destroy()
      sessionRef.current = null
    }
  }, [])

  // --- Load rows for querying --------------------------------------------
  useEffect(() => {
    const controller = new AbortController()
    readAllParquetRows(source, {
      maxRows: MAX_QUERY_ROWS,
      signal: controller.signal,
      onProgress: (loaded, total) =>
        setRowsState((s) => ({ ...s, loaded, total: Math.max(total, s.total) })),
    })
      .then(({ rows, totalRows, complete }) => {
        setRowsState({ status: "ready", rows, loaded: rows.length, total: totalRows, complete })
      })
      .catch((err: unknown) => {
        if (err instanceof DOMException && err.name === "AbortError") return
        console.error("Error loading rows for chat:", err)
        // Fall back to whatever the table already has
        setRowsState((s) => ({
          ...s,
          status: "error",
          error: err instanceof Error ? err.message : "Failed to load rows",
        }))
      })
    return () => controller.abort()
  }, [source])

  // Autoscroll on new content
  useEffect(() => {
    const el = scrollRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [messages])

  const updateAssistant = useCallback((id: number, patch: Partial<AssistantMessage>) => {
    setMessages((msgs) =>
      msgs.map((m) => (m.id === id && m.role === "assistant" ? { ...m, ...patch } : m))
    )
  }, [])

  const ensureSession = useCallback(async (): Promise<LanguageModelSession> => {
    if (sessionRef.current) return sessionRef.current
    const systemPrompt = buildSystemPrompt({
      fileName,
      totalRows: rowsState.total,
      loadedRows: rowsState.rows.length,
      schema: data.metadata.schema,
      sampleRows: rowsState.rows.slice(0, 5),
    })
    const session = await createSession({
      systemPrompt,
      onDownloadProgress: (fraction) => {
        setModelStatus("downloading")
        setDownloadProgress(fraction)
      },
    })
    setDownloadProgress(null)
    setModelStatus("available")
    sessionRef.current = session
    return session
  }, [fileName, rowsState.total, rowsState.rows, data.metadata.schema])

  const resetSession = useCallback(() => {
    sessionRef.current?.destroy()
    sessionRef.current = null
  }, [])

  /** Stop an in-flight aggregate read. The file handle is released by the reader. */
  const cancelQuery = useCallback(() => {
    queryAbortRef.current?.abort()
  }, [])

  /**
   * Run a plan (from the model or a built-in suggestion) and record the
   * result. Aggregate plans stream every batch of the file through a
   * streaming accumulator, so "total sales" covers the whole file (up to
   * MAX_QUERY_ROWS) rather than only the rows the table has loaded. Row-mode
   * plans still execute over the rows already loaded into the table.
   *
   * Returns `null` when the streaming read failed or was cancelled; in that
   * case the assistant message carries the error and no partial result is kept.
   * Otherwise returns the result plus the rows that actually fed it.
   */
  const runPlan = useCallback(
    async (
      id: number,
      plan: QueryPlan,
      explanation?: string
    ): Promise<{ result: QueryResult; coverage: { scanned: number; total: number } } | null> => {
      const sql = planToSql(plan, columns)
      const normalized = normalizePlan(plan, columns)

      if (normalized.aggregates.length === 0) {
        // Row mode: use the rows the table already has.
        const result = executePlan(rowsState.rows, normalized, columns)
        const coverage = { scanned: rowsState.rows.length, total: rowsState.total }
        updateAssistant(id, { status: "answering", explanation, sql, result, coverage })
        return { result, coverage }
      }

      // Aggregate mode: stream the file through a per-group accumulator.
      const controller = new AbortController()
      queryAbortRef.current = controller
      setStreaming(true)
      updateAssistant(id, { status: "running", explanation, sql })

      try {
        const aggregator = createStreamingAggregator(normalized, columns)
        const { totalRows, scannedRows } = await streamParquetRows(source, {
          maxRows: MAX_QUERY_ROWS,
          signal: controller.signal,
          onBatch: (batch) => {
            aggregator.addRows(batch.rows)
          },
          onProgress: (loaded, total) => updateAssistant(id, { progress: { loaded, total } }),
        })
        const result = aggregator.finish()
        const coverage = { scanned: scannedRows, total: totalRows }
        updateAssistant(id, {
          status: "answering",
          result,
          coverage,
          progress: undefined,
        })
        return { result, coverage }
      } catch (err) {
        const aborted = err instanceof DOMException && err.name === "AbortError"
        const message = aborted
          ? "The query was stopped before it could read the whole file, so no result is shown."
          : `Reading the file for this aggregate query failed: ${
              err instanceof Error ? err.message : String(err)
            }`
        // No half-computed result: drop it and show the error.
        updateAssistant(id, {
          status: aborted ? "done" : "error",
          error: message,
          result: undefined,
          coverage: undefined,
          progress: undefined,
        })
        return null
      } finally {
        if (queryAbortRef.current === controller) queryAbortRef.current = null
        setStreaming(false)
      }
    },
    [rowsState.rows, rowsState.total, columns, source, updateAssistant]
  )

  const ask = useCallback(
    async (question: string, builtInPlan?: QueryPlan) => {
      const text = question.trim()
      if (!text || busy) return

      const userId = nextId++
      const assistantId = nextId++
      setMessages((msgs) => [
        ...msgs,
        { id: userId, role: "user", text },
        { id: assistantId, role: "assistant", status: "planning" },
      ])
      setInput("")
      setBusy(true)

      const modelUsable = modelStatus !== "unsupported" && modelStatus !== "unavailable"

      try {
        // Without the on-device model, suggestions still work via their built-in plan.
        if (!modelUsable) {
          if (!builtInPlan) {
            throw new Error(describeModelStatus(modelStatus))
          }
          const run = await runPlan(assistantId, builtInPlan)
          // A cancelled/failed streaming read already set an error message;
          // don't overwrite it with a summary of a partial result.
          if (!run) return
          updateAssistant(assistantId, {
            status: "done",
            answer: summarizeWithoutModel(run.result, run.coverage),
          })
          return
        }

        const session = await ensureSession()

        // 1. Question → query plan (constrained JSON)
        let planResponse = parsePlanResponse(
          await session.prompt(text, { responseConstraint: planResponseSchema })
        )
        let run: Awaited<ReturnType<typeof runPlan>>
        try {
          run = await runPlan(assistantId, planResponse, planResponse.explanation ?? undefined)
        } catch (err) {
          if (!(err instanceof PlanError)) throw err
          // 2. One self-correction round with the validation error
          planResponse = parsePlanResponse(
            await session.prompt(
              `That query plan was rejected: ${err.message}\nReturn a corrected JSON query plan for the same question, using only the listed columns.`,
              { responseConstraint: planResponseSchema }
            )
          )
          run = await runPlan(assistantId, planResponse, planResponse.explanation ?? undefined)
        }

        // A cancelled/failed streaming read shows its own message; there is
        // no partial result to describe.
        if (!run) return

        // 3. Result → plain-language answer (streamed)
        const answerPrompt = buildAnswerPrompt(text, run.result, run.coverage.scanned, run.coverage.total)
        const answer = await promptStreamingText(session, answerPrompt, (soFar) =>
          updateAssistant(assistantId, { answer: soFar })
        )
        updateAssistant(assistantId, { status: "done", answer: answer.trim() })
      } catch (err) {
        console.error("Chat error:", err)
        const message = err instanceof Error ? err.message : String(err)
        updateAssistant(assistantId, { status: "error", error: message })
        // A blown context window or a destroyed session is best recovered by starting fresh
        if (/quota|context|destroyed|InvalidState/i.test(`${(err as Error)?.name} ${message}`)) {
          resetSession()
        }
      } finally {
        setBusy(false)
        inputRef.current?.focus()
      }
    },
    [busy, modelStatus, ensureSession, runPlan, updateAssistant, resetSession]
  )

  const handleClear = useCallback(() => {
    // Stop any aggregate query still streaming over the file.
    queryAbortRef.current?.abort()
    queryAbortRef.current = null
    setMessages([])
    resetSession()
  }, [resetSession])

  const rowsReady = rowsState.status !== "loading"
  const canType = modelStatus !== "unsupported" && modelStatus !== "unavailable" && modelStatus !== "checking"

  return (
    <div className="flex flex-col gap-4" data-testid="chat-panel">
      {/* Status strip */}
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <Badge variant="outline" className="gap-1 font-normal">
          <ShieldCheck className="w-3 h-3 text-emerald-600" />
          On-device only — nothing leaves your browser
        </Badge>
        <Badge variant="outline" className="gap-1 font-normal" data-testid="chat-rows-status">
          {rowsReady ? (
            <Database className="w-3 h-3" />
          ) : (
            <Loader2 className="w-3 h-3 animate-spin" />
          )}
          {rowsReady
            ? rowsState.complete
              ? `${rowsState.rows.length.toLocaleString()} rows ready to query`
              : `First ${rowsState.rows.length.toLocaleString()} of ${rowsState.total.toLocaleString()} rows ready to query`
            : `Loading rows… ${rowsState.loaded.toLocaleString()} / ${rowsState.total.toLocaleString()}`}
        </Badge>
        <ModelBadge status={modelStatus} progress={downloadProgress} />
        {busy && streaming && (
          <Button
            variant="ghost"
            size="sm"
            className="h-7 gap-1 text-xs"
            onClick={cancelQuery}
            data-testid="chat-cancel-query"
          >
            <X className="w-3 h-3" />
            Stop query
          </Button>
        )}
        {messages.length > 0 && (
          <Button variant="ghost" size="sm" className="ml-auto h-7 gap-1 text-xs" onClick={handleClear}>
            <RotateCcw className="w-3 h-3" />
            New chat
          </Button>
        )}
      </div>

      {/* Model unavailable notice */}
      {(modelStatus === "unsupported" || modelStatus === "unavailable") && (
        <Card className="border-amber-500/50 bg-amber-500/5" data-testid="chat-model-notice">
          <CardContent className="flex items-start gap-3 p-4">
            <AlertCircle className="mt-0.5 h-5 w-5 shrink-0 text-amber-600" />
            <div className="space-y-1 text-sm">
              <p className="font-medium text-amber-800">{describeModelStatus(modelStatus)}</p>
              <p className="text-muted-foreground">
                The suggested questions below still work without it — they run as ready-made
                queries. Free-form questions need{" "}
                <a
                  href="https://developer.chrome.com/docs/ai/prompt-api"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-primary hover:underline"
                >
                  Chrome's built-in AI
                </a>
                .
              </p>
            </div>
          </CardContent>
        </Card>
      )}

      {modelStatus === "downloadable" && messages.length === 0 && (
        <Card className="border-blue-500/40 bg-blue-500/5">
          <CardContent className="flex items-start gap-3 p-4">
            <Download className="mt-0.5 h-5 w-5 shrink-0 text-blue-600" />
            <p className="text-sm text-muted-foreground">
              {describeModelStatus("downloadable")} Asking your first question starts the download.
            </p>
          </CardContent>
        </Card>
      )}

      {/* Conversation */}
      <div
        ref={scrollRef}
        className="min-h-[200px] max-h-[520px] overflow-y-auto rounded-xl border bg-muted/30 p-4 space-y-4"
        data-testid="chat-messages"
      >
        {messages.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 py-8 text-center">
            <div className="p-3 rounded-2xl bg-primary/10 text-primary">
              <Sparkles className="w-6 h-6" />
            </div>
            <div className="space-y-1">
              <p className="font-medium">Ask anything about {fileName}</p>
              <p className="text-sm text-muted-foreground max-w-md">
                Questions are turned into a query by Gemini Nano running inside Chrome and executed
                against the file right here in your browser.
              </p>
            </div>
          </div>
        ) : (
          messages.map((m) =>
            m.role === "user" ? (
              <UserBubble key={m.id} text={m.text} />
            ) : (
              <AssistantBubble key={m.id} message={m} />
            )
          )
        )}
      </div>

      {/* Suggestions */}
      <div className="flex flex-wrap gap-2" data-testid="chat-suggestions">
        {suggestions.map((s) => (
          <button
            key={s.question}
            type="button"
            disabled={busy || !rowsReady}
            onClick={() => ask(s.question, s.plan)}
            className="rounded-full border bg-background px-3 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground disabled:opacity-50 cursor-pointer"
          >
            {s.question}
          </button>
        ))}
      </div>

      {/* Input */}
      <form
        className="flex items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault()
          ask(input)
        }}
      >
        <div className="relative flex-1">
          <Sparkles className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
          <input
            ref={inputRef}
            type="text"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder={
              canType
                ? "Ask a question about this file, e.g. “average price by category”"
                : "Free-form questions need Chrome's built-in AI — try a suggestion above"
            }
            disabled={busy || !rowsReady || !canType}
            aria-label="Ask a question about this file"
            className="w-full h-10 pl-9 pr-3 text-sm rounded-lg border border-input bg-background placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
          />
        </div>
        <Button type="submit" disabled={busy || !rowsReady || !canType || !input.trim()} className="gap-1">
          {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
          Ask
        </Button>
      </form>
    </div>
  )
}

function ModelBadge({ status, progress }: { status: ModelStatus | "checking"; progress: number | null }) {
  let label: string
  let variant: "outline" | "success" | "warning" | "info" = "outline"
  switch (status) {
    case "checking":
      label = "Checking for on-device model…"
      break
    case "available":
      label = "Gemini Nano ready"
      variant = "success"
      break
    case "downloading":
      label = progress !== null ? `Downloading model… ${Math.round(progress * 100)}%` : "Downloading model…"
      variant = "info"
      break
    case "downloadable":
      label = "Model not downloaded yet"
      variant = "warning"
      break
    case "unavailable":
    case "unsupported":
      label = "Built-in AI unavailable"
      variant = "warning"
      break
  }
  return (
    <Badge variant={variant} className="gap-1 font-normal" data-testid="chat-model-status">
      {status === "downloading" || status === "checking" ? (
        <Loader2 className="w-3 h-3 animate-spin" />
      ) : (
        <Sparkles className="w-3 h-3" />
      )}
      {label}
    </Badge>
  )
}

function UserBubble({ text }: { text: string }) {
  return (
    <div className="flex items-start justify-end gap-2">
      <div className="max-w-[80%] rounded-2xl rounded-tr-sm bg-primary px-4 py-2 text-sm text-primary-foreground">
        {text}
      </div>
      <div className="p-1.5 rounded-full bg-primary/10 text-primary shrink-0">
        <User className="w-4 h-4" />
      </div>
    </div>
  )
}

function AssistantBubble({ message }: { message: AssistantMessage }) {
  const statusLabel: Record<AssistantStatus, string | null> = {
    planning: "Thinking about how to query this…",
    running: message.progress
      ? `Reading the whole file… ${message.progress.loaded.toLocaleString()} / ${message.progress.total.toLocaleString()} rows`
      : "Reading the whole file…",
    answering: message.answer ? null : "Writing the answer…",
    done: null,
    error: null,
  }
  const pending = statusLabel[message.status]
  const coverage = message.coverage
  const partial = coverage ? coverage.scanned < coverage.total : false

  return (
    <div className="flex items-start gap-2" data-testid="chat-assistant-message" data-status={message.status}>
      <div className="p-1.5 rounded-full bg-muted text-foreground shrink-0">
        <Bot className="w-4 h-4" />
      </div>
      <div className="max-w-[90%] flex-1 space-y-2">
        <div className="rounded-2xl rounded-tl-sm border bg-background px-4 py-3 text-sm space-y-3">
          {message.status === "error" ? (
            <div className="flex items-start gap-2 text-destructive">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
              <p className="break-words">{message.error}</p>
            </div>
          ) : (
            <>
              {message.answer && <p className="whitespace-pre-wrap leading-relaxed">{message.answer}</p>}
              {!message.answer && message.error && (
                <p className="flex items-start gap-2 text-muted-foreground" data-testid="chat-coverage-note">
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                  <span className="break-words">{message.error}</span>
                </p>
              )}
              {pending && (
                <p className="flex items-center gap-2 text-muted-foreground">
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  {pending}
                </p>
              )}
            </>
          )}

          {message.result && <ResultTable result={message.result} />}

          {coverage && partial && message.result && (
            <p className="text-[11px] text-muted-foreground" data-testid="chat-coverage">
              {message.result.aggregated
                ? `Aggregate covers the first ${coverage.scanned.toLocaleString()} of ${coverage.total.toLocaleString()} rows (row limit reached)`
                : `Query ran over the ${coverage.scanned.toLocaleString()} loaded of ${coverage.total.toLocaleString()} rows`}
            </p>
          )}

          {message.sql && (
            <details className="group text-xs">
              <summary className="cursor-pointer select-none text-muted-foreground hover:text-foreground">
                {message.explanation ? `${message.explanation} · ` : ""}Show query
              </summary>
              <pre className="mt-2 overflow-x-auto rounded-lg bg-muted p-3 font-mono leading-relaxed">
                {message.sql}
              </pre>
            </details>
          )}
        </div>
      </div>
    </div>
  )
}

function ResultTable({ result }: { result: QueryResult }) {
  if (result.columns.length === 0) return null
  const rows = result.rows.slice(0, MAX_DISPLAY_ROWS)
  return (
    <div className="space-y-1" data-testid="chat-result">
      <div className="max-h-64 overflow-auto rounded-lg border">
        <Table className="text-xs">
          <TableHeader className="sticky top-0 bg-muted/80 backdrop-blur">
            <TableRow>
              {result.columns.map((c) => (
                <TableHead key={c} className="h-8 px-3 whitespace-nowrap">
                  {c}
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.length === 0 ? (
              <TableRow>
                <TableCell colSpan={result.columns.length} className="px-3 py-2 italic text-muted-foreground">
                  No rows matched
                </TableCell>
              </TableRow>
            ) : (
              rows.map((row, i) => (
                <TableRow key={i}>
                  {result.columns.map((c) => (
                    <TableCell key={c} className="px-3 py-1.5 whitespace-nowrap font-mono">
                      <Cell value={row[c]} />
                    </TableCell>
                  ))}
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>
      <p className="text-[11px] text-muted-foreground">
        {result.totalRows.toLocaleString()} {result.aggregated ? (result.totalRows === 1 ? "group" : "groups") : result.totalRows === 1 ? "row" : "rows"}
        {result.rows.length < result.totalRows && ` · showing ${rows.length}`}
        {result.rows.length > rows.length && ` · showing ${rows.length}`}
      </p>
    </div>
  )
}

function Cell({ value }: { value: unknown }) {
  if (value === null || value === undefined) {
    return <span className="italic text-muted-foreground">null</span>
  }
  if (typeof value === "number" || typeof value === "bigint") {
    return <span className="text-blue-600">{formatCell(value)}</span>
  }
  if (typeof value === "boolean") {
    return <span className={value ? "text-emerald-600" : "text-rose-600"}>{String(value)}</span>
  }
  return <>{formatCell(value, 120)}</>
}

/** Deterministic one-liner used when a suggestion runs without the model. */
function summarizeWithoutModel(result: QueryResult, coverage: { scanned: number; total: number }): string {
  const scope = coveragePhrase(coverage.scanned, coverage.total)
  const suffix = scope ? ` (${scope})` : ""
  if (result.aggregated && result.rows.length === 1 && result.columns.length === 1) {
    const col = result.columns[0]
    return `${col}: ${formatCell(result.rows[0][col])}${suffix}`
  }
  if (result.totalRows === 0) return `No rows matched.${suffix}`
  const noun = result.aggregated ? "group" : "row"
  return `${result.totalRows.toLocaleString()} ${noun}${result.totalRows === 1 ? "" : "s"}${suffix} — see the table below.`
}

/** Short coverage phrase for the without-model summary, or "" when fully covered. */
function coveragePhrase(scanned: number, total: number): string {
  if (total <= 0 || scanned >= total) return ""
  return `first ${scanned.toLocaleString()} of ${total.toLocaleString()} rows`
}
