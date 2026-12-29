Practice pages of everyday screen situations, for an assistant that works a screen for a person.
Open a page in a 1280x800 window; `?seed=N` picks a repeatable run. Requests and time limits are in `tasks.json`.
The result is in `window.__outcome`: `over` (finished), `pass` (the result), `facts` (why).
`node check.mjs` plays every page rightly and wrongly with seeds 1 and 2 in a headless Chrome of its own.
`--only name,name` limits the check to those pages; `--port N` uses a browser with that debugging port.
