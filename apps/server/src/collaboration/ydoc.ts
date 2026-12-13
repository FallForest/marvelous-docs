import * as Y from 'yjs'
import { prosemirrorToYXmlFragment, yDocToProsemirrorJSON } from 'y-prosemirror'
import { parseNativeEditorDocument, schema } from '../lib/schema.js'

/** The Yjs fragment name shared by the client and the server projection. */
export const roomField = 'default'

/** Builds a Y.Doc from Tiptap JSON. Preserve the legacy reader, but validate new native writes. */
export function createYDoc(docJson: unknown, options: { validateNative?: boolean } = {}): Y.Doc {
  const parsed = options.validateNative ? parseNativeEditorDocument(docJson) : schema.nodeFromJSON(docJson)
  const ydoc = new Y.Doc()
  prosemirrorToYXmlFragment(parsed, ydoc.getXmlFragment(roomField))
  return ydoc
}

/** Projects a Y.Doc back into the stored `{ schemaVersion, doc }` shape. */
export function contentFromYDoc(ydoc: Y.Doc) {
  return { schemaVersion: 1, doc: yDocToProsemirrorJSON(ydoc, roomField) }
}

export function yState(doc: Y.Doc) {
  return Buffer.from(Y.encodeStateAsUpdate(doc))
}
