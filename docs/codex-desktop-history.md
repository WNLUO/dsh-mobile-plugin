# Codex Desktop: catalog and saved dialogue

A Codex desktop thread can exist in the agent's catalog while the mobile host's own journal is empty. A successful empty journal is not proof that the original conversation is blank.

The optional adapter is for a desktop host with an existing, account-bound Codex app-server connection. It is not an Android extension. No new device, credential, HTTP endpoint or app-server listener is needed.

```js
const { listDesktopSessions, bindDesktopHistory } = require('dsh-mobile-plugin/host/codex-read-model');

// Return the same bound (method, params, signal) => Promise function for the
// lifetime of this authorized agent connection. Return undefined for other agents.
// The transport only needs thread/list and thread/turns/list.
bindDesktopHistory(mobileContext, getCurrentDesktopTransport);
// In the desktop host's session/list implementation:
const sessions = await listDesktopSessions(getCurrentDesktopTransport());
```

By default, the existing authenticated `/session/messages` handler tries the host journal first. Only an empty top-level conversation falls back to the current account's visible original thread. Older-page reads do not switch cursor spaces just because a populated journal has reached its beginning. Native rows contain user text and final assistant text (including older unphased replies); attachments, reasoning, tools and hidden answers are not replayed. No file references are opened by the native projection.

The catalog is metadata-only; list previews, background mirror rotation, subagent addresses and DSH journals do not opt into this history read. An empty local `/session/head` remains unknown, so a client can request the full message window. This supports reading saved turns, not attaching to a running turn or combining a partial journal with native history. Sending and live streaming are unchanged.

### Saved history as the authority

A desktop host may explicitly set `mobileContext[Symbol.for('dsh-mobile-plugin.codex-desktop.native-authority-v1')] = true` on its own Codex context after binding the reader. For selected top-level message pages and head probes, the account-filtered saved dialogue then owns the cursor even if the local journal contains events. An unavailable origin is not replaced with the journal. A client receiving `resyncRequired` must replace its snapshot without the old cursor. Original user items carry their optional Codex `clientId` as `clientMessageId`; journal-only placeholders are not proof of submission.

This flag is not a write capability. It does not change subagent addressing, list or mirror reads. Hosts needing the original authorized catalog row can reuse `visibleDesktopThread(transport, sessionId, signal)`; the model picker still returns only model and reasoning effort.

### Do not replay a conversation to render its settings

The model picker and usage statistics can request a thread's model before the user sends anything. Hosts can use `readDesktopModelSelection(transport, sessionId, signal)` when per-thread options are not yet loaded: this returns the saved model and effort from one account-scoped metadata row. Use the existing model catalog for available choices. Do not use a load/resume operation or emit historical tool events for this read.

Tool-result handlers that synchronously resolve workspace paths should use the last successfully awaited catalog for the same connection. Do not treat an asynchronous sessions accessor as an array: it would start a new enumeration for every tool result without consuming its promise. Keep the original explicit user-send path distinct from metadata reads.
