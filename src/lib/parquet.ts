import initWasm, { ParquetFile } from "parquet-wasm"
import { DataType, tableFromIPC, type Table } from "apache-arrow"
import wasmUrl from "parquet-wasm/esm/parquet_wasm_bg.wasm?url"
import { epochMsToIso } from "./dates"

export interface ParquetSchema {
  name: string
  type: string
  nullable: boolean
}

export interface ParquetMetadata {
  numRows: number
  numRowGroups: number
  schema: ParquetSchema[]
  // null when the source is a URL whose server doesn't report a size
  fileSize: number | null
}

// A Parquet file to read: either a local File or a remote URL. Remote
// sources are read with HTTP range requests, so only the footer and the
// row groups actually viewed are downloaded.
export type ParquetSource = File | { url: string }

export interface ParquetData {
  columns: string[]
  rows: Record<string, unknown>[]
  metadata: ParquetMetadata
  hasMore: boolean
  loadedRows: number
}

export interface ReadOptions {
  limit?: number
  offset?: number
}

export interface ParquetBatch {
  columns: string[]
  rows: Record<string, unknown>[]
}

/**
 * An open Parquet file that can be read batch by batch. Reusing one reader
 * across batches means the file handle and footer metadata are read once,
 * instead of per batch.
 */
export interface ParquetBatchReader {
  /** Total rows in the file, from the footer metadata. */
  totalRows: number
  /** Decode up to `limit` rows starting at `offset` into plain objects. */
  readRows(offset: number, limit: number): Promise<ParquetBatch>
  /** Release the underlying file handle. Safe to call more than once. */
  close(): void
}

/** Opens a batch reader. Injectable so tests can avoid real Parquet/WASM reads. */
export type ParquetBatchReaderFactory = (source: ParquetSource) => Promise<ParquetBatchReader>

let wasmInitialized = false

export async function initParquet() {
  if (!wasmInitialized) {
    await initWasm({ module_or_path: wasmUrl })
    wasmInitialized = true
  }
}

async function openParquet(source: ParquetSource): Promise<ParquetFile> {
  if (source instanceof File) {
    return ParquetFile.fromFile(source)
  }
  // parquet-wasm's fromUrl hangs indefinitely (rather than rejecting) when the
  // server blocks the request — most commonly a missing CORS policy. Probe with
  // a plain fetch first: it fails fast and throws a catchable error, so the UI
  // can show a real message instead of spinning forever.
  await probeUrl(source.url)
  return ParquetFile.fromUrl(source.url)
}

// Verify a remote URL is actually fetchable before parquet-wasm reads it.
// A 1-byte range GET (not HEAD — presigned URLs are signed for GET only)
// surfaces CORS blocks and 4xx/5xx responses as thrown errors.
async function probeUrl(url: string): Promise<void> {
  const res = await fetch(url, { headers: { Range: "bytes=0-0" } })
  // 206 = range honored, 200 = full body (range ignored) — both are readable.
  if (res.status !== 206 && res.status !== 200) {
    throw new Error(
      `The server returned ${res.status} ${res.statusText} for this URL.`
    )
  }
}

// Best-effort size lookup for remote sources. Uses a 1-byte range GET
// rather than HEAD because presigned URLs are signed for GET only.
async function getSourceSize(source: ParquetSource): Promise<number | null> {
  if (source instanceof File) {
    return source.size
  }
  try {
    const res = await fetch(source.url, { headers: { Range: "bytes=0-0" } })
    const contentRange = res.headers.get("Content-Range")
    if (contentRange) {
      const total = contentRange.split("/")[1]
      if (total && total !== "*") {
        return Number(total)
      }
    }
    const contentLength = res.headers.get("Content-Length")
    if (res.status === 200 && contentLength) {
      return Number(contentLength)
    }
    return null
  } catch {
    return null
  }
}

// Read metadata and schema only (fast)
export async function readParquetMetadata(source: ParquetSource): Promise<ParquetMetadata> {
  await initParquet()

  const parquetFile = await openParquet(source)

  // Get metadata
  const parquetMetadata = parquetFile.metadata()
  const fileMetadata = parquetMetadata.fileMetadata()
  const numRows = Number(fileMetadata.numRows())
  const numRowGroups = parquetMetadata.numRowGroups()

  // Get schema by reading a small sample
  const wasmSchema = parquetFile.schema()
  const ipcStream = wasmSchema.intoIPCStream()
  const schemaTable = tableFromIPC(ipcStream)

  const schemaInfo: ParquetSchema[] = schemaTable.schema.fields.map((field) => ({
    name: field.name,
    type: String(field.type),
    nullable: field.nullable,
  }))

  parquetFile.free()

  return {
    numRows,
    numRowGroups,
    schema: schemaInfo,
    fileSize: await getSourceSize(source),
  }
}

// Convert an Arrow table into plain row objects, with timestamp/date columns
// rendered as ISO 8601 strings.
function arrowTableToRows(arrowTable: Table): ParquetBatch {
  const columns = arrowTable.schema.fields.map((field) => field.name)

  const dateColumns = new Set(
    arrowTable.schema.fields
      .filter((field) => DataType.isTimestamp(field.type) || DataType.isDate(field.type))
      .map((field) => field.name)
  )

  const rows: Record<string, unknown>[] = []
  for (let i = 0; i < arrowTable.numRows; i++) {
    const row: Record<string, unknown> = {}
    for (const column of columns) {
      const col = arrowTable.getChild(column)
      if (col) {
        const value = col.get(i)
        row[column] = dateColumns.has(column) ? epochMsToIso(value) : value
      }
    }
    rows.push(row)
  }

  return { columns, rows }
}

// Read data with pagination support
export async function readParquetData(
  source: ParquetSource,
  options: ReadOptions = {}
): Promise<{
  rows: Record<string, unknown>[]
  columns: string[]
  totalRows: number
  loadedRows: number
  hasMore: boolean
}> {
  await initParquet()

  const { limit = 1000, offset = 0 } = options

  const parquetFile = await openParquet(source)

  try {
    // Get total rows
    const parquetMetadata = parquetFile.metadata()
    const fileMetadata = parquetMetadata.fileMetadata()
    const totalRows = Number(fileMetadata.numRows())

    // Read the table with limit and offset
    const wasmTable = await parquetFile.read({
      limit,
      offset,
    })

    // Convert to Arrow IPC and parse with apache-arrow. `intoIPCStream`
    // consumes the WASM table; the Arrow table lives in JS memory afterwards.
    const ipcStream = wasmTable.intoIPCStream()
    const arrowTable = tableFromIPC(ipcStream)
    const { rows, columns } = arrowTableToRows(arrowTable)

    const loadedRows = offset + rows.length
    const hasMore = loadedRows < totalRows

    return {
      rows,
      columns,
      totalRows,
      loadedRows,
      hasMore,
    }
  } finally {
    parquetFile.free()
  }
}

// Convenience function for initial load
export async function readParquetFile(
  source: ParquetSource,
  initialLimit: number = 1000
): Promise<ParquetData> {
  await initParquet()

  // Read metadata first
  const metadata = await readParquetMetadata(source)

  // Then read initial data
  const { rows, columns, loadedRows, hasMore } = await readParquetData(source, {
    limit: initialLimit,
    offset: 0,
  })

  return {
    columns,
    rows,
    metadata,
    hasMore,
    loadedRows,
  }
}

// Load more data incrementally
export async function loadMoreParquetData(
  source: ParquetSource,
  currentOffset: number,
  batchSize: number = 1000
): Promise<{
  rows: Record<string, unknown>[]
  loadedRows: number
  hasMore: boolean
}> {
  const { rows, loadedRows, hasMore } = await readParquetData(source, {
    limit: batchSize,
    offset: currentOffset,
  })

  return { rows, loadedRows, hasMore }
}

// Read (up to) all rows of a file for in-browser querying. Rows are decoded
// in batches so the UI can show progress; `maxRows` bounds memory for huge
// files — callers surface the "first N of M rows" coverage to the user.
export async function readAllParquetRows(
  source: ParquetSource,
  options: {
    maxRows?: number
    batchSize?: number
    onProgress?: (loaded: number, total: number) => void
    signal?: AbortSignal
    /** Test seam: open a fake reader instead of reading a real Parquet file. */
    readerFactory?: ParquetBatchReaderFactory
  } = {}
): Promise<{ rows: Record<string, unknown>[]; columns: string[]; totalRows: number; complete: boolean }> {
  const rows: Record<string, unknown>[] = []
  let columns: string[] = []

  const { totalRows, scannedRows } = await streamParquetRows(source, {
    ...options,
    onBatch: (batch) => {
      columns = batch.columns
      for (const row of batch.rows) rows.push(row)
    },
  })

  return { rows, columns, totalRows, complete: scannedRows >= totalRows }
}

/**
 * Open a batch reader over one Parquet source. The file handle (and its
 * footer metadata) stays open until `close()`, so consecutive batches don't
 * re-open the file or re-read the metadata.
 */
export async function openParquetBatchReader(source: ParquetSource): Promise<ParquetBatchReader> {
  await initParquet()

  const parquetFile = await openParquet(source)
  let closed = false

  let totalRows: number
  try {
    const parquetMetadata = parquetFile.metadata()
    totalRows = Number(parquetMetadata.fileMetadata().numRows())
  } catch (err) {
    // Don't leak the handle if reading the footer metadata fails.
    parquetFile.free()
    throw err
  }

  return {
    totalRows,
    async readRows(offset, limit) {
      if (closed) throw new Error("The Parquet reader has already been closed.")
      const wasmTable = await parquetFile.read({ limit, offset })
      // `intoIPCStream` consumes the WASM table; the resulting Arrow table
      // lives in JS memory and is released with the batch that holds it.
      return arrowTableToRows(tableFromIPC(wasmTable.intoIPCStream()))
    },
    close() {
      if (closed) return
      closed = true
      parquetFile.free()
    },
  }
}

/**
 * Stream rows from a file batch by batch, without accumulating them. Each
 * batch is handed to `onBatch` and may then be dropped by the caller; only
 * `maxRows` rows are ever decoded (default 100,000).
 *
 * The file handle is reused across batches and released on every exit path:
 * normal completion, `maxRows` reached, `onBatch`/read errors, and abort.
 * After abort no further progress callbacks fire.
 */
export async function streamParquetRows(
  source: ParquetSource,
  options: {
    maxRows?: number
    batchSize?: number
    onBatch?: (batch: ParquetBatch) => void | Promise<void>
    onProgress?: (loaded: number, total: number) => void
    signal?: AbortSignal
    /** Test seam: open a fake reader instead of reading a real Parquet file. */
    readerFactory?: ParquetBatchReaderFactory
  } = {}
): Promise<{ totalRows: number; scannedRows: number; complete: boolean }> {
  const {
    maxRows = 100_000,
    batchSize = 10_000,
    onBatch,
    onProgress,
    signal,
    readerFactory = openParquetBatchReader,
  } = options

  const abortError = () => new DOMException("Aborted", "AbortError")

  let reader: ParquetBatchReader | null = null
  let scannedRows = 0
  let totalRows = 0

  try {
    if (signal?.aborted) throw abortError()
    reader = await readerFactory(source)
    // A reader may finish opening after the caller has already cancelled.
    if (signal?.aborted) throw abortError()
    totalRows = reader.totalRows

    for (;;) {
      if (signal?.aborted) throw abortError()
      const remaining = maxRows - scannedRows
      if (remaining <= 0) break

      const batch = await reader.readRows(scannedRows, Math.min(batchSize, remaining))
      // Abort can happen while a batch is decoding. Drop it and stop — no
      // progress callback should fire after cancellation.
      if (signal?.aborted) throw abortError()

      if (batch.rows.length === 0) break
      await onBatch?.(batch)
      // A callback may cancel the read (e.g. the UI stops the stream). Once
      // aborted, drop this batch and never report progress again.
      if (signal?.aborted) throw abortError()
      scannedRows += batch.rows.length
      onProgress?.(scannedRows, Math.min(totalRows, maxRows))

      if (scannedRows >= totalRows) break
    }
  } finally {
    reader?.close()
  }

  return { totalRows, scannedRows, complete: scannedRows >= totalRows }
}
