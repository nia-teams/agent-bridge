# Pi maintainer guidance

- Keep one `pi --mode rpc` child per current Nia session, including between turns. Persist the absolute `get_state.data.sessionFile`; use `--session` on replacement and only retry an unavailable file before prompting.
- Gate `SessionHost.onSteer` on a verified active run. Use `steer` for admitted inputs and preserve their order. Follow up only when Pi explicitly rejected a steer as idle or the input never reached RPC. Surface ambiguous outcomes without replay.
- Wait for `agent_settled` unless Pi handled the prompt without a run. For legacy Pi, confirm idle through `get_state` after retry, compaction and queued work drain. Frame JSONL on LF and correlate responses by ID.
- Bind collaboration calls to the current turn. Revoke the loopback capability and clean up the Pi child and temporary prompt directory together. Preserve native Pi permission handling and cancel headless extension dialogs.
