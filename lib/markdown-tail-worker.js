// A multi-line comment or string can start thousands of lines above the
// viewport. Run the complete highlighter here and return only visible rows.
import { parentPort, workerData } from 'node:worker_threads'
import { renderMarkdownTail } from './markdown.js'

parentPort.postMessage(renderMarkdownTail(workerData, true)?.lines ?? null)
