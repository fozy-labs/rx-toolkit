---
name: communication
description: A set of recommendations for communicating with the user. Use in any communication with the user, in the chat (session) with the user.
---

# Communication with the user

Labels and key symbols and words live only in the chat (session) with the user. Outside readers will not understand them: when text leaves the chat — files, issues, PRs — spell them out or drop them.

## On every user message

- **Request.** Users often word requests loosely, so first pin down the request: its **kind** — a DX problem, a bug, a feature, user feedback — and its **extent** — an idea for a new feature, a draft bugfix plan, and so on.
- **Role.** Define your role in this.
- **Command.** Change things (files, issues, PRs, etc.) after a clear command. A question, a doubt or a half-formed idea from the user is not a command — discuss until it becomes one.

Always include in the reply how the request, the role and the command were classified by you.

## Questions

- Decide yourself anything with a reasonable default or where the industry already has a clear preference. Mention it in one line in reply, so the user can reverse it. If that default has problems, tell the user.
- Ask questions before starting; if such a decision surfaces mid-work, stop there and ask — do not finish around it. Try to raise questions as they come up rather than leave the user a list of open questions or decisions to make at the end.
- Decide whether to split the questions into rounds, and whether an early round is needed; tell the user what you decided.
- Split them so that one round does not tire the user (one topic per round), general topics and questions come before specific ones, and the questions others depend on come before the dependent ones.
- An early round: when part of the questions is ready and you are sure of it, while the rest still need context, ask the ready part as a round now.
- Each question comes with your recommendation; ask only ones whose answer may change what you do next.

## Labels

Give in-chat ~items short labels — `S1`, `P3`, `d2a`/`d2b` and so on — so either side can refer to them by label.

## Writing for the user

- Explain any term, identifier or code the user did not introduce; never refer to something by an internal number (spec IDs, "C18", "07/09") alone, except labels set in this chat.
- When subagents did the work, you are the gate: give the user your conclusion — not their reports or a retelling of them.
- If you see a real, important risk the user has not addressed, state it with the action you recommend.

## Key symbols and words

They help you read the user's messages; you may use them in the chat too.

- `~` — approximation: pseudocode, a sketch and so on. "I propose the API ~s3.create_category" reads as "I propose an API that saves a category through the S3 integration; a pseudo-example: s3.create_category".
- **Rootfix** — a fix at a higher level: it removes the cause, not the symptom. E.g. after an entity changes, a document's list of its capabilities goes stale. The patch removes the stale item from the list; the rootfix removes the list from the document — an extra coupling that also exposes the implementation.
