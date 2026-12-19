---
name: remember
description: Save a confirmed preference, active focus, project decision, playbook, or insight into zhi.
---

# Remember in Zhi

Call `zhi_remember` with:
- `title`: short, descriptive title
- `content`: concise, concrete statement of the fact, decision, or playbook
- `kind`: one of `preference`, `interest`, `principle`, `active`, `daily`, `task`, `concept`, `decision`, `playbook`
- `supersedes`: optional array of older IDs replaced by this entry

Never store unconfirmed guesses or unexecuted proposals as active facts.
