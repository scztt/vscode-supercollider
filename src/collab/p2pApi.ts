// Copied from p2p-live-share src/api/types.ts. Keep in sync with the API version below.

import type { Disposable, Event, Uri } from 'vscode'

// The API other extensions get from
//   await vscode.extensions.getExtension('kermanx.p2p-live-share')?.activate()
// This file only depends on `vscode` types, so it can be copied as is.

export interface P2PLiveShareApi {
  readonly apiVersion: 1
  readonly session: Session | undefined
  readonly onDidChangeSession: Event<Session | undefined>
}

export interface Session {
  readonly role: 'host' | 'guest'

  readonly id: string
  readonly hostId: string
  /** This participant, as the others see it. (Missing before the API added it.) */
  readonly self?: Participant
  /** Everyone else in the session. */
  readonly peers: readonly Participant[]
  readonly onDidChangePeers: Event<readonly Participant[]>

  getService: (name: string) => Service
  toSharedUri: (uri: Uri) => Uri | undefined
  toLocalUri: (uri: Uri) => Uri | undefined
}

export interface Participant {
  readonly id: string
  readonly name: string
}

export interface Service {
  request: (method: string, params?: unknown, peerId?: string) => Promise<unknown>
  notify: (method: string, params?: unknown, peerIds?: string | string[]) => void
  onRequest: (method: string, handler: (params: unknown, sender: string) => unknown) => Disposable
  onNotify: (method: string, handler: (params: unknown, sender: string) => void) => Disposable
}
