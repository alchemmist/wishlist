# Wishlist project memory

Choose the narrowest route that answers the question. Nothing is required reading in sequence.

| Starting point | Open |
| --- | --- |
| Name, alias, variable or table | [Entity lookup](entities.md) |
| Error, stale state, failed test or release | [Symptom lookup](symptoms.md) |
| Product rules and viewer roles | [Context](context.md) · [User guide](../README.md) |
| Trace a page or sign-in | [Serving boundaries](architecture.md#serving-a-page) · [Identity](architecture.md#identity) |
| Change schema, query or importer | [Database lifecycle](architecture.md#database-lifecycle) · [Change recipes](development.md) |
| Edit, order, archive or book a gift | [Gift lifecycle](architecture.md#gift-lifecycle) · [Reservations](architecture.md#reservation-identity) |
| Drafts, Save/Stop, mobile, bookmarks or zoom | [Browser state](frontend.md) · [Media pipeline](images.md) |
| Followers, Telegram or RabbitMQ | [Outbox and worker](integrations.md#outbox-and-worker) · [Account settings](integrations.md#account-settings) · [Bot AMQP cutover](operations.md#bot-transport-cutover) |
| Configure a client or add a tool | [Client setup](../README.md#connect-an-mcp-client) · [MCP transport](integrations.md#mcp-transport) |
| Run locally, extend a contract or select tests | [Development](development.md) · [CI](../CI.md) |
| Preview, trusted release or rollout | [PR beta](operations.md#pr-beta-workflows) · [Release boundary](operations.md#release-boundary) · [Operational limits](../AGENTS.md) |
| Latency or missing traces | [Observability](../OBSERVABILITY.md) |
| Why or what was verified? | [Decisions](decisions.md) · [Historical evidence](history.md) · [Audit](../AUDIT.md) |
| Maintain this wiki | [Agent instructions](../AGENTS.md) · [Maintenance and checks](maintenance.md) |

Implementation and tests describe the checked-out revision. Deployment intent belongs to the owning Homelab chart and values, not historical acceptance notes. Never infer live health from either.
