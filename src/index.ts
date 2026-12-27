// ── DPUse Framework
import type { AuditStreamOptions, BuildStructureIndexOptions, DataFormatId, ListStructureEntriesOptions, ListStructureEntriesResult } from '@dpuse/dpuse-shared';
import { constructIssueCollector, loadReaderShared, resolveDecoderId } from '@dpuse/dpuse-shared';
import type { ParsedRecord, ParsedRecordsChunk, ParsePreviewOptions, ParsePreviewResult, ParseStreamOptions, ParseStreamSummary } from '@dpuse/dpuse-shared';
import type { SampleIssue, StreamAudit, StructuredParserInterface, StructureEntry, StructureIndex, StructureLocator, StructureNode } from '@dpuse/dpuse-shared';
import type { StructurePath, ToolConfig } from '@dpuse/dpuse-shared';

// ── Local Framework
import { constructHeaderRecord, constructRecord, constructTableShape, createItemReader, flattenItem, type TableShape } from '@/itemRecords';
import { countLineFeeds, createPositionTracker, LINE_FEED_BYTE, type PositionTracker } from '@/textPosition';
import { createStructureWalker, isNumberText, isStructureError, type JsonValue, type OpenContainer, type StartInside } from '@/structureWalker';
import type { StructureError, StructureWalker, StructureWalkerHandlers, StructureWalkerOptions } from '@/structureWalker';

// ── Types ────────────────────────────────────────────────────────────────────────────────────────────────────────────

// A node while its list or object is still being read. The set and flag work out its keys and whether it reads as rows.
interface NodeDraft {
    container: OpenContainer;
    hasNonObjectItem: boolean;
    keySet: Set<string>;
    node: StructureNode;
}

// How far a read got, and why it ended early.
interface ReadOutcome {
    byteCount: number;
    error: StructureError | undefined;
}

// What a row parse has read and not yet handed over.
interface RowState {
    isHeaderSent: boolean;
    itemFields: Map<string, JsonValue>[];
    nonUniformRecordCount: number;
    recordCount: number;
    shape: TableShape | undefined;
}

// A read of a stream's items as rows. A JSON document is read through one walker. JSON Lines is read a line at a time,
// as its preview is, so a line that cannot be read is skipped and the lines after it are still read.
interface RowReading {
    byteCount: () => number;
    end: () => void; // The stream has ended, so what is still open is settled.
    isComplete: () => boolean; // False when the read stopped early, at the limit, the stop signal or a syntax error.
    isReading: () => boolean;
    write: (slice: Uint8Array) => void;
}

// What both kinds of read need.
interface RowReadingInput {
    addIssue: (issue: SampleIssue) => void;
    isLimitReached: (endOffset: number) => boolean; // The byte limit has been passed, or the stop signal has fired.
    rowState: RowState;
}

// ── Constants ────────────────────────────────────────────────────────────────────────────────────────────────────────

const DEFAULT_MAX_DEPTH = 4;
const DEFAULT_MAX_VALUE_LENGTH = 200;
const DEFAULT_RECORD_BUFFER_SIZE = 10_000;
const CHECKPOINT_ITEM_COUNT = 1000; // A list's items between checkpoints. A page read from a checkpoint skips at most this many items.
const INDEXED_ITEM_COUNT = 1; // A list's items indexed as nodes of their own.
const MAX_KEY_COUNT = 200; // The most keys a node lists, so an object used as a map with millions of keys stays small in the index.

const ENCODING_MESSAGE = 'JSON must be encoded as UTF-8.';

const CARRIAGE_RETURN_BYTE = 0x0d;
const SPACE_BYTE = 0x20;
const TAB_BYTE = 0x09;
const BLANK_LINE_BYTES = new Set([CARRIAGE_RETURN_BYTE, SPACE_BYTE, TAB_BYTE]);

// WebKit hands over a file stream in pieces of about 18 MB, against about 2 MB in Chromium. Each piece is read in slices
// of this size, so rows are handed over and the abort checked often. A slice is a view, not a copy.
const MAX_SLICE_BYTE_COUNT = 1_048_576;

// Thrown by a handler to stop reading once enough is known. The walker passes it back out of 'write'.
const STOP_READING = new Error('Reading stopped once enough was known.');

// ── Tools ────────────────────────────────────────────────────────────────────────────────────────────────────────────

export class Tool implements StructuredParserInterface {
    private readonly toolConfigs;

    constructor(toolConfigs: ToolConfig[]) {
        this.toolConfigs = toolConfigs;
    }

    /**
     * Build structure index. Maps the lists and objects of the item, or of its start for a preview, with a locator for
     * each, so any of them can be read again on its own. Suggests the list to read as the table when there is only one.
     * A syntax error ends the map early and is reported in it. Memory stays small however large the item.
     */
    async buildStructureIndex(stream: ReadableStream<Uint8Array>, options: BuildStructureIndexOptions): Promise<StructureIndex> {
        if (!isUtf8(options.encodingId)) {
            await stream.cancel();
            return {
                byteCount: 0,
                isComplete: false,
                issues: [constructIssue('JSON_ENCODING', ENCODING_MESSAGE, undefined)],
                nodes: [],
                suggestedStructurePath: undefined,
                tableCandidateCount: 0
            };
        }
        const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
        const drafts = new Map<OpenContainer, NodeDraft>();
        const nodes: StructureNode[] = [];
        // A list's first items show the shape of the rest, which checkpoints locate, so a long list adds little to the
        // index. A list or object inside one not indexed is not indexed either.
        const isIndexed = (container: OpenContainer): boolean => {
            if (container.depth > maxDepth) return false;
            if (container.parent == null) return true;
            const isSampleItem = container.parent.kindId !== 'list' || (typeof container.key === 'number' && container.key < INDEXED_ITEM_COUNT);
            return isSampleItem && drafts.has(container.parent);
        };
        // A list's item: a checkpoint every so many items, and a note when an item is not an object.
        const takeItem = (parent: OpenContainer | undefined, key: number | string | undefined, startOffset: number, isObject: boolean): void => {
            const parentDraft = parent == null ? undefined : drafts.get(parent);
            if (typeof key !== 'number' || parentDraft?.node.kindId !== 'list') return;
            if (key % CHECKPOINT_ITEM_COUNT === 0) parentDraft.node.checkpoints.push({ itemIndex: key, locator: constructInsideLocator(startOffset, 'list', key) });
            if (!isObject) parentDraft.hasNonObjectItem = true;
        };
        const handlers: StructureWalkerHandlers = {
            onContainerEnd: (container, endOffset) => {
                const draft = drafts.get(container);
                if (draft == null) return;
                draft.node.locator.endOffset = endOffset;
                draft.node.isComplete = true;
                completeNode(draft);
                drafts.delete(container);
            },
            onContainerStart: (container) => {
                takeItem(container.parent, container.key, container.startOffset, container.kindId === 'object');
                if (!isIndexed(container)) return;
                const node: StructureNode = {
                    checkpoints: [],
                    childCount: 0,
                    isComplete: false,
                    isTableCandidate: false,
                    keys: [],
                    kindId: container.kindId,
                    locator: { endOffset: undefined, startOffset: container.startOffset, state: undefined },
                    path: container.path
                };
                nodes.push(node);
                drafts.set(container, { container, hasNonObjectItem: false, keySet: new Set(), node });
            },
            onKey: (container, key) => {
                addKey(drafts.get(container), key);
                const parentDraft = container.parent == null ? undefined : drafts.get(container.parent);
                if (parentDraft?.node.kindId === 'list') addKey(parentDraft, key); // A list's keys are those of its object items.
            },
            onScalar: (scalar) => {
                takeItem(scalar.parent, scalar.key, scalar.startOffset, false);
            }
        };
        const tracker = createPositionTracker(true);
        const walker = createStructureWalker(constructWalkerOptions(options.dataFormatId), handlers);
        const outcome = await readStream(stream, { abortSignal: options.abortSignal, isEnded: options.isComplete, onProgress: options.onProgress, tracker, walker });
        // Lists and objects still open where reading stopped are kept with what was read of them. A checkpoint carries
        // on to the end of its list, so it takes the list's end once known.
        for (const draft of drafts.values()) completeNode(draft);
        for (const node of nodes) for (const checkpoint of node.checkpoints) checkpoint.locator.endOffset = node.locator.endOffset;
        const issues = outcome.error == null ? [] : [constructSyntaxIssue(outcome.error, tracker)];
        return { byteCount: outcome.byteCount, isComplete: options.isComplete && outcome.error == null, issues, nodes, ...suggestStructurePath(nodes, options.dataFormatId) };
    }

    /**
     * List structure entries. Lists one page of a list or object for a viewer that opens one level at a time, and says
     * where the next page starts. Reading stops as soon as the page is known, so a page near the start of a large node is
     * quick.
     */
    async listStructureEntries(stream: ReadableStream<Uint8Array>, options: ListStructureEntriesOptions): Promise<ListStructureEntriesResult> {
        const maxValueLength = options.maxValueLength ?? DEFAULT_MAX_VALUE_LENGTH;
        const { locator } = options;
        const entries: StructureEntry[] = [];
        let nextLocator: StructureLocator | undefined;
        let openScalarEntry: StructureEntry | undefined; // A text, number or other single value only ends where the next token starts.
        let tokenOffset = 0; // Where the latest token started.
        let keyOffset = 0; // Where the latest key started, because the next page of an object starts at a key, before its value.
        // Called as an entry starts. Once the page is full, the next entry is where the next page starts.
        const startEntry = (entry: StructureEntry, parent: OpenContainer | undefined): void => {
            if (entries.length >= options.entryCount) {
                const isObjectEntry = parent?.kindId === 'object';
                const firstIndex = typeof entry.key === 'number' ? entry.key : (parent?.childCount ?? 1) - 1;
                const startOffset = isObjectEntry ? keyOffset : entry.locator.startOffset;
                nextLocator = { ...constructInsideLocator(startOffset, isObjectEntry ? 'object' : 'list', firstIndex), endOffset: locator.endOffset };
                throw STOP_READING;
            }
            entries.push(entry);
        };
        const walkerOptions: StructureWalkerOptions = {
            baseOffset: locator.startOffset,
            isJsonLines: options.dataFormatId === 'jsonl' && options.path.length === 0,
            rootPath: options.path,
            startInside: readStartInside(locator.state)
        };
        const walker = createStructureWalker(walkerOptions, {
            onContainerEnd: (container, endOffset) => {
                if (container.depth === 0) throw STOP_READING;
                if (container.depth !== 1) return;
                const entry = entries.at(-1);
                if (entry == null) return;
                entry.locator.endOffset = endOffset;
                entry.childCount = container.childCount;
            },
            onContainerStart: (container) => {
                if (container.depth !== 1) return;
                const entryLocator = { endOffset: undefined, startOffset: container.startOffset, state: undefined };
                startEntry({ childCount: 0, isValueCut: false, key: container.key ?? '', kindId: container.kindId, locator: entryLocator, value: undefined }, container.parent);
            },
            onKey: (container) => {
                if (container.depth === 0) keyOffset = tokenOffset;
            },
            onScalar: (scalar) => {
                if (scalar.parent?.depth !== 0) return;
                const text = describeScalar(scalar.value);
                const isValueCut = text != null && text.length > maxValueLength;
                const entry: StructureEntry = {
                    childCount: undefined,
                    isValueCut,
                    key: scalar.key ?? '',
                    kindId: scalar.kindId,
                    locator: { endOffset: undefined, startOffset: scalar.startOffset, state: undefined },
                    value: isValueCut ? text.slice(0, maxValueLength) : text
                };
                startEntry(entry, scalar.parent);
                openScalarEntry = entry;
            },
            onTokenStart: (offset) => {
                tokenOffset = offset;
                if (openScalarEntry == null) return;
                openScalarEntry.locator.endOffset = offset;
                openScalarEntry = undefined;
            }
        });
        const tracker = createPositionTracker(locator.startOffset === 0);
        const outcome = await readStream(stream, { abortSignal: options.abortSignal, isEnded: true, onProgress: undefined, tracker, walker });
        if (openScalarEntry != null) openScalarEntry.locator.endOffset = locator.startOffset + outcome.byteCount;
        const issues = outcome.error == null ? [] : [constructSyntaxIssue(outcome.error, tracker)];
        return { entries, issues, nextLocator };
    }

    /**
     * Parse stream. Reads the list at 'structurePath', or at the top of the item when it is not given, as rows: a header
     * of column names, then one row per item. The columns are those found in the first chunk of items. A later item with
     * a field outside them keeps its other fields and counts as not uniform. Stops between items at 'byteLimit' or when
     * 'stopSignal' fires. A syntax error, which text that is not valid UTF-8 is too, is reported as an issue in the
     * summary, not thrown. A JSON document cannot be
     * read past one, so the read stops there, keeps the rows before it and is not complete. In JSON Lines only the
     * line is skipped. The caller owns the stream and its fetch.
     */
    async *parseStream(stream: ReadableStream<Uint8Array>, options: ParseStreamOptions): AsyncGenerator<ParsedRecordsChunk, ParseStreamSummary, undefined> {
        options.abortSignal.throwIfAborted();
        if (!isUtf8(options.encodingId)) throw new Error(ENCODING_MESSAGE);
        const recordsPerChunk = Math.max(1, Math.floor(options.chunkSize ?? DEFAULT_RECORD_BUFFER_SIZE));
        const rowState: RowState = { isHeaderSent: false, itemFields: [], nonUniformRecordCount: 0, recordCount: 0, shape: undefined };
        const { addIssue, summariseIssues } = constructIssueCollector();
        const isLimitReached = (endOffset: number): boolean => (options.byteLimit != null && endOffset >= options.byteLimit) || options.stopSignal?.aborted === true;
        const readingInput: RowReadingInput = { addIssue, isLimitReached, rowState };
        const reading = options.dataFormatId === 'jsonl' ? createLineReading(readingInput) : createDocumentReading(readingInput, options.structurePath ?? []);
        const reader = stream.getReader();
        const cancelRead = (): void => {
            void cancelReader(reader, options.abortSignal.reason);
        };
        options.abortSignal.addEventListener('abort', cancelRead, { once: true });

        let lineCount = 0;
        try {
            let result = await reader.read();
            while (!result.done && reading.isReading()) {
                lineCount += countLineFeeds(result.value);
                for (let sliceStart = 0; sliceStart < result.value.length && reading.isReading(); sliceStart += MAX_SLICE_BYTE_COUNT) {
                    options.abortSignal.throwIfAborted();
                    reading.write(result.value.subarray(sliceStart, sliceStart + MAX_SLICE_BYTE_COUNT));
                    yield* takeRows(rowState, recordsPerChunk, false);
                }
                if (reading.isReading()) result = await reader.read();
            }
            options.abortSignal.throwIfAborted();
            if (reading.isReading()) reading.end();
            yield* takeRows(rowState, recordsPerChunk, true);
            return {
                byteCount: reading.byteCount(),
                commentLineCount: 0,
                emptyLineCount: 0,
                isComplete: reading.isComplete(),
                ...summariseIssues(),
                lineCount,
                nonUniformRecordCount: rowState.nonUniformRecordCount,
                recordCount: rowState.recordCount,
                replacementCharacterCount: 0 // Text that is not valid UTF-8 is never replaced: it is a syntax error, reported as an issue.
            };
        } finally {
            options.abortSignal.removeEventListener('abort', cancelRead);
            void cancelReader(reader); // Releases the item when reading stops before the end. A stream already read through ignores it.
        }
    }

    /**
     * Parse preview. Reads the preview's bytes the same way as 'parseStream', so only UTF-8 is read. A preview cut short
     * ends in the middle of the JSON, so only an error in what was read is an issue, and the items read before the cut
     * are kept. In JSON Lines each line is read on its own, so a line that cannot be read is an issue and the lines after
     * it are still read.
     */
    parsePreview(bytes: Uint8Array, options: ParsePreviewOptions): Promise<ParsePreviewResult> {
        if (!isUtf8(options.encodingId)) {
            const issues = [constructIssue('JSON_ENCODING', ENCODING_MESSAGE, undefined)];
            return Promise.resolve({ hasHeaders: undefined, issues, parsedRecords: [], recordDelimiterId: '\n', valueDelimiterId: undefined });
        }
        const items: Map<string, JsonValue>[] = [];
        const issues = options.dataFormatId === 'jsonl' ? parseLines(bytes, options.isComplete, items) : parseDocument(bytes, options, items);
        const shape = constructTableShape(items);
        const parsedRecords: ParsedRecord[] = items.length === 0 ? [] : [constructHeaderRecord(shape), ...items.map((fields) => constructRecord(fields, shape).record)];
        const hasHeaders = items.length === 0 ? undefined : true; // Column names are taken from keys, so the first record is always a header.
        return Promise.resolve({ hasHeaders, issues, parsedRecords, recordDelimiterId: '\n', valueDelimiterId: undefined }); // Synchronous, but the interface allows a parser that is not.
    }

    /**
     * Audit stream. Reads the records as 'parseStream' does and audits their values with the shared reader library,
     * 'dpuse-reader-shared', so no record is handed over to be audited. Yields the number of records in each chunk
     * once it is audited, and returns the audit for the caller to complete. The read stops between items at
     * 'byteLimit' or when 'stopSignal' fires, as 'parseStream' does, and the audit is of the items read before then.
     */
    async *auditStream(stream: ReadableStream<Uint8Array>, options: AuditStreamOptions): AsyncGenerator<{ recordCount: number }, StreamAudit, undefined> {
        const { auditParsedStream } = await loadReaderShared(this.toolConfigs);
        return yield* auditParsedStream(this.parseStream(stream, options), options.hasHeaders);
    }
}

// ── Helpers ──────────────────────────────────────────────────────────────────────────────────────────────────────────

//#region: Reading helpers.

// Options for a walk of the whole item from its start.
function constructWalkerOptions(dataFormatId: DataFormatId): StructureWalkerOptions {
    return { baseOffset: 0, isJsonLines: dataFormatId === 'jsonl', rootPath: [], startInside: undefined };
}

// JSON is UTF-8 by its standard, and an index counts bytes of the item itself, so other encodings are not read.
function isUtf8(encodingId: string): boolean {
    return resolveDecoderId(encodingId) === 'utf-8';
}

// Feeds the stream to the walker a slice at a time, and ends the walk when 'isEnded'. A preview is not ended, because it
// stops part way. Stops early, without error, when a handler has all it needs. A syntax error stops it too, and is
// returned rather than thrown, so the caller keeps what was read before it.
async function readStream(
    stream: ReadableStream<Uint8Array>,
    input: { abortSignal: AbortSignal; isEnded: boolean; onProgress: ((byteCount: number) => void) | undefined; tracker: PositionTracker; walker: StructureWalker }
): Promise<ReadOutcome> {
    const { abortSignal, isEnded, onProgress, tracker, walker } = input;
    abortSignal.throwIfAborted();
    const reader = stream.getReader();
    const cancelRead = (): void => {
        void cancelReader(reader, abortSignal.reason);
    };
    abortSignal.addEventListener('abort', cancelRead, { once: true });
    try {
        let result = await reader.read();
        while (!result.done) {
            for (let sliceStart = 0; sliceStart < result.value.length; sliceStart += MAX_SLICE_BYTE_COUNT) {
                abortSignal.throwIfAborted();
                const slice = result.value.subarray(sliceStart, sliceStart + MAX_SLICE_BYTE_COUNT);
                tracker.take(slice, walker.byteCount());
                walker.write(slice);
            }
            onProgress?.(walker.byteCount());
            result = await reader.read();
        }
        abortSignal.throwIfAborted();
        if (isEnded) walker.end();
        return { byteCount: walker.byteCount(), error: undefined };
    } catch (error) {
        if (error === STOP_READING) return { byteCount: walker.byteCount(), error: undefined };
        if (isStructureError(error)) return { byteCount: walker.byteCount(), error };
        throw error;
    } finally {
        abortSignal.removeEventListener('abort', cancelRead);
        void cancelReader(reader);
    }
}

// Cancels a read without waiting for it. Cancelling a stream that has already failed rejects with its failure, which the
// read itself has already thrown, so the rejection is dropped rather than left unhandled.
async function cancelReader(reader: ReadableStreamDefaultReader<Uint8Array>, reason?: unknown): Promise<void> {
    try {
        await reader.cancel(reason);
    } catch {
        // The read has already thrown this failure.
    }
}

// Reads a JSON document's items as rows through one walker. A syntax error ends the read, because the rest of a document
// cannot be made sense of after one. It is reported as an issue with its line and column, and the rows before it are
// kept. A list that was never found is a failure, unless a syntax error is why.
function createDocumentReading({ addIssue, isLimitReached, rowState }: RowReadingInput, structurePath: StructurePath): RowReading {
    let hasSyntaxError = false;
    let isStopped = false;
    const itemReader = createItemReader(structurePath, (item, endOffset) => {
        rowState.itemFields.push(flattenItem(item));
        if (!isLimitReached(endOffset)) return;
        isStopped = true;
        throw STOP_READING;
    });
    const walker = createStructureWalker(constructWalkerOptions('json'), itemReader.handlers);
    const tracker = createPositionTracker(true);
    // A stop ends the step quietly, because the handler that stopped it has already recorded why.
    const runWalker = (run: () => void): void => {
        try {
            run();
        } catch (error) {
            if (error === STOP_READING) return;
            if (!isStructureError(error)) throw error;
            addIssue(constructSyntaxIssue(error, tracker));
            hasSyntaxError = true;
            isStopped = true;
        }
    };
    return {
        byteCount: () => walker.byteCount(),
        end: (): void => {
            runWalker(() => {
                walker.end();
            });
            if (!hasSyntaxError && !itemReader.isTargetFound()) throw new Error(`Nothing found at ${describePath(structurePath)}.`);
        },
        isComplete: () => !isStopped,
        isReading: () => !isStopped && !itemReader.isTargetClosed(),
        write: (slice): void => {
            tracker.take(slice, walker.byteCount());
            runWalker(() => {
                walker.write(slice);
            });
        }
    };
}

// Reads JSON Lines a line at a time, each on its own, as 'parseLines' reads a preview, so a stream and its preview skip
// and report the same lines. The part of a line that ends in a later slice is kept until its end arrives.
function createLineReading({ addIssue, isLimitReached, rowState }: RowReadingInput): RowReading {
    let byteCount = 0;
    let isStopped = false;
    let lineNumber = 0;
    let lineStart: Uint8Array | undefined;
    const takeLine = (line: Uint8Array, endOffset: number): void => {
        lineNumber++;
        if (!isBlankLine(line)) {
            const error = readLine(line, rowState.itemFields);
            if (error != null) addIssue(constructLineIssue(error, line, lineNumber));
        }
        if (isLimitReached(endOffset)) isStopped = true;
    };
    return {
        byteCount: () => byteCount,
        end: (): void => {
            if (lineStart != null) takeLine(lineStart, byteCount);
            lineStart = undefined;
        },
        isComplete: () => !isStopped,
        isReading: () => !isStopped,
        write: (slice): void => {
            const sliceStartOffset = byteCount;
            byteCount += slice.length;
            let offset = 0;
            for (let index = slice.indexOf(LINE_FEED_BYTE); index !== -1 && !isStopped; index = slice.indexOf(LINE_FEED_BYTE, offset)) {
                const lineEnd = slice.subarray(offset, index);
                takeLine(lineStart == null ? lineEnd : concatenateBytes(lineStart, lineEnd), sliceStartOffset + index + 1);
                lineStart = undefined;
                offset = index + 1;
            }
            if (isStopped || offset === slice.length) return;
            // A copy, because the slice is a view of a piece of the stream that is let go.
            lineStart = lineStart == null ? slice.slice(offset) : concatenateBytes(lineStart, slice.subarray(offset));
        }
    };
}

function concatenateBytes(first: Uint8Array, second: Uint8Array): Uint8Array {
    const bytes = new Uint8Array(first.length + second.length);
    bytes.set(first);
    bytes.set(second, first.length);
    return bytes;
}

//#region: Preview helpers.

// Reads a whole JSON document, or the start of one, into items, and returns the issues found.
function parseDocument(bytes: Uint8Array, options: ParsePreviewOptions, items: Map<string, JsonValue>[]): SampleIssue[] {
    const itemReader = createItemReader(options.structurePath ?? [], (item) => {
        items.push(flattenItem(item));
    });
    const walker = createStructureWalker(constructWalkerOptions('json'), itemReader.handlers);
    const tracker = createPositionTracker(true);
    tracker.take(bytes, 0);
    try {
        walker.write(bytes);
        if (options.isComplete) walker.end();
    } catch (error) {
        if (!isStructureError(error)) throw error;
        return [constructSyntaxIssue(error, tracker)];
    }
    const isMissing = options.isComplete && !itemReader.isTargetFound();
    return isMissing ? [constructIssue('JSON_NOT_FOUND', `Nothing found at ${describePath(options.structurePath ?? [])}.`, undefined)] : [];
}

// Reads each line of JSON Lines on its own, so one that cannot be read is an issue and the rest are still read. The last
// line of a preview cut short is where the cut fell, so it is not an issue.
function parseLines(bytes: Uint8Array, isComplete: boolean, items: Map<string, JsonValue>[]): SampleIssue[] {
    const issues: SampleIssue[] = [];
    const lines = splitLines(bytes);
    for (const [lineIndex, line] of lines.entries()) {
        if (isBlankLine(line)) continue;
        const error = readLine(line, items);
        const isCutOff = !isComplete && lineIndex === lines.length - 1;
        if (error != null && !isCutOff) issues.push(constructLineIssue(error, line, lineIndex + 1));
    }
    return issues;
}

// Reads one line of JSON Lines on its own and adds its items. A line that cannot be read adds none, and its syntax error
// is returned, not thrown, so the caller reads on.
function readLine(line: Uint8Array, items: Map<string, JsonValue>[]): StructureError | undefined {
    const lineItems: JsonValue[] = [];
    const itemReader = createItemReader([], (item) => {
        lineItems.push(item);
    });
    const walker = createStructureWalker(constructWalkerOptions('json'), itemReader.handlers);
    try {
        walker.write(line);
        walker.end();
    } catch (error) {
        if (!isStructureError(error)) throw error;
        return error;
    }
    for (const item of lineItems) items.push(flattenItem(item));
    return undefined;
}

// The bytes of each line, split at each line feed. A line feed is one byte in UTF-8 and never part of another character.
function splitLines(bytes: Uint8Array): Uint8Array[] {
    const lines: Uint8Array[] = [];
    let lineStart = 0;
    for (let index = bytes.indexOf(LINE_FEED_BYTE); index !== -1; index = bytes.indexOf(LINE_FEED_BYTE, lineStart)) {
        lines.push(bytes.subarray(lineStart, index));
        lineStart = index + 1;
    }
    lines.push(bytes.subarray(lineStart));
    return lines;
}

// Only JSON whitespace: spaces, tabs and the carriage return of a Windows line ending.
function isBlankLine(line: Uint8Array): boolean {
    return line.every((byte) => BLANK_LINE_BYTES.has(byte));
}

//#region: Row helpers.

// Hands over the rows read so far, a chunk at a time. The first chunk fixes the columns and starts with the header.
// Only full chunks go until the item has been read, then the rest goes too.
function* takeRows(rowState: RowState, recordsPerChunk: number, isFinal: boolean): Generator<ParsedRecordsChunk> {
    while (rowState.itemFields.length >= recordsPerChunk || (isFinal && rowState.itemFields.length > 0)) {
        const itemFields = rowState.itemFields.splice(0, recordsPerChunk);
        rowState.shape ??= constructTableShape(itemFields);
        const records: ParsedRecord[] = [];
        if (!rowState.isHeaderSent) {
            records.push(constructHeaderRecord(rowState.shape));
            rowState.isHeaderSent = true;
        }
        for (const fields of itemFields) {
            const { hasUnknownField, record } = constructRecord(fields, rowState.shape);
            if (hasUnknownField) rowState.nonUniformRecordCount++;
            records.push(record);
        }
        rowState.recordCount += records.length;
        yield { records, typeId: 'parsingRecordArray' };
    }
}

//#region: Structure helpers.

function addKey(draft: NodeDraft | undefined, key: string): void {
    if (draft != null && draft.keySet.size < MAX_KEY_COUNT) draft.keySet.add(key);
}

// Fills in what a node's list or object showed, as far as it was read.
function completeNode(draft: NodeDraft): void {
    draft.node.childCount = draft.container.childCount;
    draft.node.isTableCandidate = draft.node.kindId === 'list' && draft.container.childCount > 0 && !draft.hasNonObjectItem;
    draft.node.keys = draft.keySet.values().toArray();
}

// A list is suggested as the table when it is the only one that reads as rows. A list inside a list's item, such as the
// lines of one order, is one item's detail, so it is not counted. JSON Lines is always read line by line.
function suggestStructurePath(nodes: StructureNode[], dataFormatId: DataFormatId): Pick<StructureIndex, 'suggestedStructurePath' | 'tableCandidateCount'> {
    const candidates = nodes.filter((node) => node.isTableCandidate && node.path.every((segment) => typeof segment === 'string'));
    if (dataFormatId === 'jsonl') return { suggestedStructurePath: nodes.length > 0 ? [] : undefined, tableCandidateCount: candidates.length };
    return { suggestedStructurePath: candidates.length === 1 ? candidates[0]?.path : undefined, tableCandidateCount: candidates.length };
}

// A locator for reading from an entry part way through a list or object. Its state says where, so the walker starts
// inside the container rather than expecting it to open. It reads on to the end of the item until the end is known.
function constructInsideLocator(startOffset: number, kindId: StartInside['kindId'], firstIndex: number): StructureLocator {
    const startInside: StartInside = { firstIndex, kindId };
    return { endOffset: undefined, startOffset, state: JSON.stringify(startInside) };
}

function readStartInside(state: string | undefined): StartInside | undefined {
    if (state == null) return undefined;
    const startInside = JSON.parse(state) as StartInside;
    return { firstIndex: startInside.firstIndex, kindId: startInside.kindId };
}

// A single value as text: a number as written, a string as decoded. Null has no text.
function describeScalar(value: JsonValue): string | undefined {
    if (value == null) return undefined;
    if (typeof value === 'string') return value;
    if (typeof value === 'boolean') return String(value);
    return isNumberText(value) ? value.numberText : undefined;
}

function describePath(path: StructurePath): string {
    return path.length === 0 ? 'the top of the item' : `'${path.join(' › ')}'`;
}

//#region: Issue helpers.

// The message leaves out the line and column, because the issue carries them and the app shows them beside it. Only a
// position the tracker cannot place on a line goes into the message, as a byte offset, so the issue still says where.
function describeSyntaxError(error: StructureError, lineNumber: number | undefined): string {
    const message = error.message.replace(/\.$/u, '');
    return lineNumber == null ? `${message} at byte ${String(error.offset)}.` : `${message}.`;
}

function constructSyntaxIssue(error: StructureError, tracker: PositionTracker): SampleIssue {
    const { columnNumber, excerpt, lineNumber } = tracker.locate(error.offset);
    return { ...constructIssue('JSON_INVALID', describeSyntaxError(error, lineNumber), excerpt), columnNumber, lineNumber };
}

// A line of JSON Lines that cannot be read. A warning, because the lines after it are still read. A syntax error in a
// JSON document stays an error, because nothing after it is.
function constructLineIssue(error: StructureError, bytes: Uint8Array, lineNumber: number): SampleIssue {
    const tracker = createPositionTracker(true);
    tracker.take(bytes, 0);
    const { columnNumber, excerpt } = tracker.locate(error.offset);
    return { ...constructIssue('JSON_INVALID', describeSyntaxError(error, lineNumber), excerpt), columnNumber, lineNumber, severityId: 'warning' };
}

function constructIssue(id: string, message: string, value: string | undefined): SampleIssue {
    return { columnNumber: undefined, endLineNumber: undefined, fieldNumber: undefined, id, lineNumber: undefined, message, severityId: 'error', value };
}
