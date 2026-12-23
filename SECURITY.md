# Security

Report a way past the gate, or a break the search should have found, through GitHub's private vulnerability reporting on this repository. Only the current `main` gets fixes. Don't put credentials or private data in an issue.

## What it defends

Switchyard stands between an agent and the tools you give it. It assumes the agent may ask for anything, in any order, from any number of threads or clients, and may repeat, race or malform its calls. Under that assumption it promises the seven things listed in [`guard/README.md`](guard/README.md#what-the-gate-promises).

| Threat | What happens |
| --- | --- |
| A capability the policy doesn't name | Refused |
| An argument the policy doesn't list, or a value outside its limits | Refused. Paths are worked out before they are compared, and odd URLs are refused outright |
| Two conflicting calls racing | One is let in, the other is held |
| A result that arrives after a stop | Withheld, and nothing more is committed |
| A stop followed at once by a reset | The old call stays stopped, and its route stays locked until it ends |
| Changing arguments after approval | The approval doesn't apply |
| One person approving twice, or an agent approving its own call | Not counted |
| Negative or fractional costs | Refused |
| An edited ledger | `switchyard verify` names the first entry that doesn't fit |
| A ledger that can't be written | Everything stops |
| Two JSON readers disagreeing about one MCP message | The proxy forwards its own copy of what it checked, never the client's bytes |

## What it doesn't defend

- **Another way round.** If the agent holds the credentials, it can call the service directly. Give the credentials to the guarded tool or server, not to the agent.
- **What a tool does inside.** The gate checks the arguments of a call. A tool that opens other files or follows a redirect does so unseen. A symlink inside an allowed folder can lead out of it.
- **Work already done.** Stopping a call doesn't undo it. A Python function stops at its next `checkpoint()`. An MCP server is asked to cancel and may not.
- **Someone with access to the machine.** They can rewrite the ledger and its whole chain unless it has a key they can't read, and they can use the operator commands. Approver names given on the command line are not authenticated.
- **More than one process.** Stops and budgets are held in memory by one process, and rebuilt from its ledger when it starts.
- **A claim nobody wrote.** The search tests the claims in the policy, up to the bound it prints.

## The web page

It is static, sends nothing anywhere and stores nothing. A shared policy travels after the `#` in the link, which browsers don't send to servers. `vercel.json` sets a content policy that allows only the site's own files.
