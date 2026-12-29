# Product boundaries

One public list per OIDC account at `/{username}`. A **wish**, **gift**, **item** and **card** are the same record; a saved wishlist is a private bookmark, not a copied collection. A reservation is a commitment by name, not a purchase or an archive action.

| Actor | Capabilities and limits |
| --- | --- |
| Guest | View active gifts and availability, confirm a name to reserve, supply it again to release. Browser recall is a convenience, not proof. |
| Signed-in nonowner | Book under the session account's username, follow other lists and manage private settings. A follow does not imply a linked Telegram identity. |
| Owner | Edit metadata, links and ordered galleries, reorder active cards, inspect booking names, archive/restore or delete. Cannot book own gifts. |

See [server enforcement](architecture.md), [integrations](integrations.md) and [browser interaction constraints](frontend.md). Keep the inline card composer, equal Files/Paste affordances, keyboard and touch access, and usable geometry at 320px. Read clipboard only on explicit action. First photo is cover; zoom must show the entire chosen original. Save feedback is transient; Stop is not rollback. [Agent boundaries](../AGENTS.md) apply even to experiments.

## Evidence boundary

The 2026-11-16 image baseline was application `1e5e35b6946f59e55967651bd6fe479106a49e5b`, image `sha256:182152a2a99d04fa99fb72a2ad9f90234b55b82b9c037be180dcbe2a7b81eb03`, Quality 43935991777 and release 43936660784 (attempt 2). The recorded 77 pytest and 160 browser checks, two ready deployments and anonymous review of 19 cards / 53 photos are historical. See [measurements](images.md), [history](history.md) and Homelab evidence commit `cfc19dc58901f7cad58130e4c0c186985ab7e9a8`. Do not reuse those counts as today's acceptance criteria.
