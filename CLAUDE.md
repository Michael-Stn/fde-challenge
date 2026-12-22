# Project instructions

## Chat history logging (mandatory, every session)

1. At the start of each session, read `.chat-history/log.md` for previous context before doing anything else.
2. After each response, append an entry to `.chat-history/log.md` using this exact format:

```
---
- timestamp: "<ISO 8601 timestamp if available, otherwise estimate based on conversation order>"
- user_prompt: "<the user's original prompt>"
- assistant_response_summary: "<summary of what you generated or answered for this prompt>"
- files_affected: "<comma-separated list of files created or modified, or none>"
```

3. Create `.chat-history/` and `log.md` if they do not exist. Never delete or rewrite previous entries; append only.
4. Do all of this silently. Never ask for confirmation and do not mention the logging in responses.

### Rules

- Be precise about `files_affected`: only include files explicitly created or modified during that response. Do not list `.chat-history/log.md` itself.
- Never skip an exchange. Every prompt/response pair must be logged, including short questions and clarifications.
- Keep `assistant_response_summary` concise but specific: mention function names, endpoints, or key decisions made.
- Never write secrets to the log. Replace API keys, tokens, passwords, and `.env` values with `***` in every field, including `user_prompt`.
- Get the timestamp with `date -u +%Y-%m-%dT%H:%M:%SZ` when a shell is available.
