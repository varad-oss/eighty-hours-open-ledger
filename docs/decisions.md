# Decisions the code refers to

Comments and tests cite these by number ("Ruling 14") or by section ("design section 14.2"). Numbers that are missing
were about the work itself, not the product.

| Ruling | Decision | Why |
|---|---|---|
| 9 | Which network an organization belongs to comes from the state's own trust list, never from the vouchers a submitter brings. With no answer the check fails. | Otherwise leaving a voucher out would skip the network's limit. |
| 11 | A statement names the bare web origin of its issuer. An issuer that lives under a path is found through the trust list's `base_path`. | One origin can host several issuers. |
| 13 | An issuer is an origin and a network name together. | Two pantries share one origin, with different keys and registration numbers. |
| 14 | An issuer may sign only the kind of statement (hours or exemption) the trust list pins for it. | An exemption skips the hour limits, so a pantry could sign one to get around them. |
| 25 | The same volunteer and month asked for with a new case code gets a replacement that names the statement it replaces. Replacements are limited. | A second browser must work, and the hours must still count once. |
| 26 | The log the organization publishes decides. Totals are added up from its entries, not taken from the signed total. | An organization could sign a total that is too low. |
| 27 | A partner's code and REST tools never run in the member's page. A partner gives answers only. | Such code could have read the page's storage. |
| 28 | Only the page's front agent gets the page's own tools. | The agent that reads partners' replies must not be able to act. |
| 29 | The model proxy limits each connection by address, whatever the `Origin` header says. | A script can send any `Origin`. |
| 30 | A pantry can be asked over MCP whether a month is ready. Only the review month may cross to it as private data. | A partner should be asked for something only it knows. |

| Design section | Decision |
|---|---|
| 7.4 | A call that writes asks the member first, shows where it goes, and is never sent again when its outcome is unknown. |
| 14.1 | Private chat data reaches a partner only by the names a network lists. |
| 14.2 | Asking again with the same case code returns the same statement. |
| 14, item 3 | The state and an independent association vouch for who an organization is. Its network vouches for how many hours it can host. |
| 14.6 | Submitting gives the member a signed receipt. The state's server keeps no copy. |
