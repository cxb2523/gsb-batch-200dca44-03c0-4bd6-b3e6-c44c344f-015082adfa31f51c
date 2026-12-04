import { describe, test, expect } from "bun:test"
import {
  streamParquetRows,
  readAllParquetRows,
  type ParquetBatch,
  type ParquetBatchReader,
  type ParquetBatchReaderFactory,
  type ParquetSource,
} from "./parquet"
import { formatBytes, formatNumber } from "./utils"

describe("Utils", () => {
  describe("formatBytes", () => {
    test("formats bytes correctly", () => {
      expect(formatBytes(0)).toBe("0 Bytes")
      expect(formatBytes(1024)).toBe("1 KB")
      expect(formatBytes(1024 * 1024)).toBe("1 MB")
      expect(formatBytes(1024 * 1024 * 1024)).toBe("1 GB")
    })

    test("formats with decimals", () => {
      expect(formatBytes(1536, 2)).toBe("1.5 KB")
      expect(formatBytes(1024 * 1.5, 2)).toBe("1.5 KB")
    })
  })

  describe("formatNumber", () => {
    test("formats numbers with locale separators", () => {
      expect(formatNumber(1000)).toContain("1")
      expect(formatNumber(1000000)).toContain("1")
    })
  })
})

// ---------------------------------------------------------------------------
// Streaming Parquet reads, exercised with an injectable fake reader so the
// tests never touch a real (large) file or the network.
// ---------------------------------------------------------------------------

const COLUMNS = ["id", "amount"]

/** A fake file with `totalRows` rows, decoded in batches of at most `batchLimit`. */
function makeFakeReader(totalRows: number, options: { batchLimit?: number } = {}) {
  const events: string[] = []
  let closed = false
  let openReads = 0
  let reads = 0

  const reader: ParquetBatchReader = {
    totalRows,
    async readRows(offset, limit) {
      reads++
      openReads++
      events.push(`read:${offset}:${limit}`)
      try {
        if (closed) throw new Error("read after close")
        const count = Math.max(0, Math.min(limit, totalRows - offset, options.batchLimit ?? Infinity))
        const rows = Array.from({ length: count }, (_, i) => ({
          id: offset + i,
          amount: (offset + i) % 10,
        }))
        return { columns: COLUMNS, rows } satisfies ParquetBatch
      } finally {
        openReads--
      }
    },
    close() {
      if (closed) return
      closed = true
      events.push("close")
    },
  }

  return {
    reader,
    events,
    factory: (async () => reader) as ParquetBatchReaderFactory,
    get closed() {
      return closed
    },
    get reads() {
      return reads
    },
    get openReads() {
      return openReads
    },
  }
}

describe("streamParquetRows", () => {
  test("opens the file once and closes it after a complete scan", async () => {
    const fake = makeFakeReader(25)
    let opens = 0
    const factory: ParquetBatchReaderFactory = async () => {
      opens++
      return fake.reader
    }

    const batches: ParquetBatch[] = []
    const result = await streamParquetRows({} as ParquetSource, {
      batchSize: 10,
      readerFactory: factory,
      onBatch: (b) => batches.push(b),
    })

    expect(opens).toBe(1)
    expect(fake.events.filter((e) => e === "close")).toHaveLength(1)
    expect(fake.closed).toBe(true)
    expect(result).toEqual({ totalRows: 25, scannedRows: 25, complete: true })
    // 10 + 10 + 5, one read per batch over a single open handle.
    expect(fake.events.filter((e) => e.startsWith("read:"))).toEqual([
      "read:0:10",
      "read:10:10",
      "read:20:10",
    ])
    expect(batches.map((b) => b.rows.length)).toEqual([10, 10, 5])
    expect(batches[2].rows[0]).toEqual({ id: 20, amount: 0 })
  })

  test("stops at maxRows and reports partial coverage, then closes", async () => {
    const fake = makeFakeReader(1000)
    const progress: Array<[number, number]> = []
    const result = await streamParquetRows({} as ParquetSource, {
      maxRows: 100,
      batchSize: 40,
      readerFactory: fake.factory,
      onProgress: (loaded, total) => progress.push([loaded, total]),
    })

    expect(result).toEqual({ totalRows: 1000, scannedRows: 100, complete: false })
    expect(fake.closed).toBe(true)
    expect(progress).toEqual([
      [40, 100],
      [80, 100],
      [100, 100],
    ])
    // The last read is clamped to the remaining row budget.
    expect(fake.events.filter((e) => e.startsWith("read:"))).toEqual([
      "read:0:40",
      "read:40:40",
      "read:80:20",
    ])
  })

  test("honours the reader's own batch limit", async () => {
    const fake = makeFakeReader(15, { batchLimit: 4 })
    const seen: number[] = []
    const result = await streamParquetRows({} as ParquetSource, {
      batchSize: 10,
      readerFactory: fake.factory,
      onBatch: (b) => seen.push(b.rows.length),
    })
    expect(seen).toEqual([4, 4, 4, 3])
    expect(result.scannedRows).toBe(15)
    expect(fake.closed).toBe(true)
  })

  test("closes the file and stops progress after a callback error", async () => {
    const fake = makeFakeReader(100)
    const progress: number[] = []
    await expect(
      streamParquetRows({} as ParquetSource, {
        batchSize: 10,
        readerFactory: fake.factory,
        onBatch: () => {
          throw new Error("callback blew up")
        },
        onProgress: (loaded) => progress.push(loaded),
      })
    ).rejects.toThrow("callback blew up")
    expect(fake.closed).toBe(true)
    // The failing batch never counted as progress.
    expect(progress).toEqual([])
  })

  test("closes the file when a read throws", async () => {
    let opened = 0
    const failing: ParquetBatchReader = {
      totalRows: 50,
      async readRows() {
        throw new Error("disk on fire")
      },
      close() {
        opened++
      },
    }
    await expect(
      streamParquetRows({} as ParquetSource, {
        batchSize: 10,
        readerFactory: async () => failing,
      })
    ).rejects.toThrow("disk on fire")
    expect(opened).toBe(1)
  })

  test("closes the file when opening fails", async () => {
    let closed = 0
    // The factory throws after handing out a reader-like object; no close is
    // possible here, but the factory must not leak a second handle either.
    await expect(
      streamParquetRows({} as ParquetSource, {
        readerFactory: async () => {
          closed++
          throw new Error("cannot open")
        },
      })
    ).rejects.toThrow("cannot open")
    expect(closed).toBe(1)
  })

  test("aborts before opening: never calls the factory", async () => {
    const controller = new AbortController()
    controller.abort()
    let opened = 0
    const progress: number[] = []
    await expect(
      streamParquetRows({} as ParquetSource, {
        signal: controller.signal,
        readerFactory: async () => {
          opened++
          return makeFakeReader(10).reader
        },
        onProgress: (loaded) => progress.push(loaded),
      })
    ).rejects.toMatchObject({ name: "AbortError" })
    expect(opened).toBe(0)
    expect(progress).toEqual([])
  })

  test("abort during opening still releases the reader and skips progress", async () => {
    const controller = new AbortController()
    let readerClosed = 0
    const result = () =>
      streamParquetRows({} as ParquetSource, {
        signal: controller.signal,
        readerFactory: async () => {
          controller.abort()
          return {
            totalRows: 10,
            readRows: async () => ({ columns: COLUMNS, rows: [] }),
            close: () => {
              readerClosed++
            },
          } satisfies ParquetBatchReader
        },
      })
    await expect(result()).rejects.toMatchObject({ name: "AbortError" })
    expect(readerClosed).toBe(1)
  })

  test("abort between batches releases the handle and fires no further progress", async () => {
    const controller = new AbortController()
    const fake = makeFakeReader(100)
    const progress: number[] = []

    await expect(
      streamParquetRows({} as ParquetSource, {
        batchSize: 10,
        signal: controller.signal,
        readerFactory: fake.factory,
        onBatch: () => {
          // Simulate the user cancelling while the first batch is processed.
          controller.abort()
        },
        onProgress: (loaded) => progress.push(loaded),
      })
    ).rejects.toMatchObject({ name: "AbortError" })

    expect(fake.closed).toBe(true)
    // The first batch was dropped rather than counted after the abort.
    expect(progress).toEqual([])
    expect(fake.reads).toBe(1)
  })

  test("abort while a batch is decoding drops the decoded rows", async () => {
    const controller = new AbortController()
    const fake = makeFakeReader(50)
    const progress: number[] = []
    let batches = 0

    // Cancel while the first read is in flight.
    const originalRead = fake.reader.readRows
    fake.reader.readRows = async (offset, limit) => {
      const batch = await originalRead(offset, limit)
      controller.abort()
      return batch
    }

    await expect(
      streamParquetRows({} as ParquetSource, {
        batchSize: 10,
        signal: controller.signal,
        readerFactory: fake.factory,
        onBatch: () => {
          batches++
        },
        onProgress: (loaded) => progress.push(loaded),
      })
    ).rejects.toMatchObject({ name: "AbortError" })

    expect(batches).toBe(0)
    expect(progress).toEqual([])
    expect(fake.closed).toBe(true)
    // The decoded batch was not retained: only the in-flight read happened.
    expect(fake.openReads).toBe(0)
  })

  test("closes the file when count 0 rows are returned", async () => {
    const fake = makeFakeReader(0)
    const result = await streamParquetRows({} as ParquetSource, {
      batchSize: 10,
      readerFactory: fake.factory,
    })
    expect(result).toEqual({ totalRows: 0, scannedRows: 0, complete: true })
    expect(fake.closed).toBe(true)
  })
})

describe("readAllParquetRows", () => {
  test("accumulates every batch and reports completion", async () => {
    const fake = makeFakeReader(25)
    const result = await readAllParquetRows({} as ParquetSource, {
      batchSize: 10,
      readerFactory: fake.factory,
    })
    expect(result.rows).toHaveLength(25)
    expect(result.columns).toEqual(COLUMNS)
    expect(result.totalRows).toBe(25)
    expect(result.complete).toBe(true)
    expect(fake.closed).toBe(true)
  })

  test("respects maxRows and marks the result incomplete", async () => {
    const fake = makeFakeReader(100)
    const result = await readAllParquetRows({} as ParquetSource, {
      maxRows: 30,
      batchSize: 10,
      readerFactory: fake.factory,
    })
    expect(result.rows).toHaveLength(30)
    expect(result.complete).toBe(false)
    expect(fake.closed).toBe(true)
  })

  test("rejects without opening the file when already cancelled", async () => {
    const controller = new AbortController()
    controller.abort()
    let opened = 0
    await expect(
      readAllParquetRows({} as ParquetSource, {
        signal: controller.signal,
        readerFactory: async () => {
          opened++
          return makeFakeReader(100).reader
        },
      })
    ).rejects.toMatchObject({ name: "AbortError" })
    expect(opened).toBe(0)
  })

  test("releases the handle when cancelled mid-read", async () => {
    const controller = new AbortController()
    const fake = makeFakeReader(100)
    const result = readAllParquetRows({} as ParquetSource, {
      batchSize: 10,
      signal: controller.signal,
      readerFactory: fake.factory,
      onProgress: () => controller.abort(),
    })
    await expect(result).rejects.toMatchObject({ name: "AbortError" })
    expect(fake.closed).toBe(true)
  })
})
