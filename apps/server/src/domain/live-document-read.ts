import { flushRoom, rooms } from '../collaboration/rooms.js'

/**
 * Read an already-authorized live document snapshot. Authorization must happen
 * in `read`; when a collaboration room exists, flush after that first read and
 * run the authorization/read callback again against the projected row.
 */
export async function readLiveDocument<T>(documentId: string, read: () => Promise<T | null>): Promise<T | null> {
  const initial = await read()
  if (initial === null) return null
  const room = rooms.get(documentId)
  if (!room) return initial
  await flushRoom(room)
  return read()
}
