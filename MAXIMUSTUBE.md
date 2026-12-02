# MaximusTube

Fork of [TizenTube](https://github.com/reisxd/TizenTube) (GPL-3.0, by Reis Can) for Samsung Tizen TVs via TizenBrew.

Adds `mods/features/adshield.js`, a three-layer ad shield on top of TizenTube's filter:

1. **Prune** ad keys (`adPlacements`, `adSlots`, `playerAds`, ad break params...) from every response path, including nested player responses, `Response.json()` and XHR `responseType: 'json'`.
2. **Block** ad and ad-tracking requests (`/pagead/`, doubleclick, `/api/stats/ads`, `/ptracking`, midroll) with an empty answer.
3. **Watchdog**: if an ad still plays, mute it, jump to its end and press Skip.

All layers follow TizenTube's existing "AdBlock" setting.

Install in TizenBrew: Module Manager → add `gh/FranciscoJ1511/MaximusTube`.
