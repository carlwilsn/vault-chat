# Writing an app

An app is one folder, `.apps/<Name>/`: `app.html` (below) and the file it keeps its state in, which the box makes on the first change. Make the folder with `make`, write `app.html` whole, then `check`. To change an app, edit the part of `app.html` that changes: it is taken up in place, on every screen, with the state, what is typed and what is open kept.

```html
<!doctype html>
<script type="application/json" id="app">
{"name":"Water","about":"Glasses of water a day","state":"water.json","icon":"M7 3h10l-1.5 18h-7z"}
</script>
<script id="actions">
actions({
  fresh: () => ({ days: {} }),                       // the state when there is no file yet
  do: {                                              // changes; Carl's clicks, you, other apps and the clock all use these
    drink: { about: "Count glasses", args: { n: "number?" }, run(s, a, c) { const d = day(c.now); s.days[d] = Math.max(0, (s.days[d] ?? 0) + (a.n ?? 1)); } },
  },
  read: { glance: { about: "Today so far", args: {}, run: (s, a, c) => `${s.days[day(c.now)] ?? 0} glasses today` } },
});
</script>
<style>.n{font-size:48px}</style>
<script>
view((s, ui) => html`<h1>Today</h1><p class="n">${s.days[day()] ?? 0}</p>
  <div class="row"><button class="main" do="drink">A glass</button><button do="drink" with="${{ n: -1 }}">Take one back</button></div>`);
</script>
```

**Declaration.** `name`, `about`, `icon` (one 24×24 line path), `state` (a file name beside the page: .json gives the value, .csv .svg .txt and the like give `{text}`; or `box:workers`, `box:apps`, what the box knows; those only read). Optional: `uses` (["To do"]: other apps it may read and call; no others), `files` (names beside the page read as bytes), `background` ({"clock":[{"every":"10m","do":"drink","about":"…"}],"follow":[{"app":"To do","do":"…"}]}: runs while closed once Carl switches it on), `process` ({"command","path","reads"}: a program that serves HTTP on 127.0.0.1:$PORT; then no scripts. With "versions", a git repository, $TREE is one of its worktrees, first the branch in "version". It has no network, reads its folder and `reads`, writes only its `data` folder, $DATA (in the vault: kept in its history and synced, so only what is worth keeping), and $CACHE (on the box, kept between runs: build caches, downloads)), `web` (true: `app.web`, the web pages in his tiles).

**An address app** is the simplest kind: the declaration with `url` (http or https) and nothing else, no scripts. Opening it opens that address in one web tile, and opening it again focuses that tile. `"bar": true` shows the tile's address bar with the cursor in it (a browser); left out, the bar is hidden (a site, a dev server) and Carl never sees the address.

To Carl an app is an app: its name and icon, never an address, a port, a server, a log or that something runs behind it. Keep those out of `about` and of every text on the page too.

Nothing asks Carl: an app has what its declaration names, and anything else is refused. A page opens a web address, asks the agent or turns another app's switch only on a click or a key in it, his or yours.

**Actions** are plain functions `run(s, a, c)`: change `s`, return a short text to say what was done, throw a plain sentence to refuse. No network, no DOM, no Date.now(): the time is `c.now`. Argument types: text, number, yes/no, time (gives ms), list, any; `?` makes one optional; `: words` explain it. `c`: `now`, `who`, `random()`, `id()`, `use("To do").read("list", {…})` (await it), `use("To do").do("add", {…})`. Helpers in both scripts: `midnight(ms)`, `addDays(ms, n)`, `day(ms)` "2026-12-23", `when(ms)` "2026-12-23T14:00", `fmtDay`, `fmtTime`. Give every app a `glance`: one short line. What the actions script defines, the view can use.

**Files.** Put what it needs beside the page and name each in `files`; `app.bytes("game.wasm")` gives an ArrayBuffer, tens of MB are fine; wasm runs. It can load nothing from the internet.

**View.** `html` escapes values, joins lists, writes an object in an attribute as JSON; `raw("…")` does not escape. Give list items a `key`.
- `do="name" with="${{…}}"` on a button, a form (its named fields are the values; Enter sends it) or a field (on change).
- `set="${{ tab: "all" }}"` changes `ui`, this view's own memory, read as `ui.tab`; null forgets.
- `<ul sort="move">` drag to reorder: does `move {id: key, to}`. `<div pop="#anchor" close="${{ edit: null }}">` a small panel beside something.
- `app.do(name, args)`, `app.undo()`, `app.open("app:To do")`, `app.ask("…")` (puts a question to the agent), `app.bytes("file")`.
- `see("To do", "list", {done: false})`: what another app's reading action says, right in the view; undefined until it is there; drawn again whenever that app changes. Keep the arguments steady (`midnight()`, not `Date.now()`). Needs `uses`.
- `on("click", ".x", (el, e) => …)`, `drag(".x", {start, move, end, click})`, `keys({ n: () => … })`, `every(ms, fn)`, `frame((dt) => …)` for drawing, `readings({ name: () => … })` for what only the running page knows (a game's own state: the agent reads it while it plays), `after(fn)` after each render, `say("text")`. An element with `keep` is left alone by rendering (a canvas).
- `"fill": true` in the declaration: `#app` is the tile's height, for a canvas or panes of its own.

**Look.** The base styles h1, h2, p, small, buttons, inputs, tables; classes `row`, `grow`, `push`, `list`, `tabs`, `big`, `soft`, `num`, `none`, `main`, `bare`. Colours: `--fg --bg --soft --rule --tint --red --green --blue --amber`, which follow the theme. Keep it plain: thin rules, no cards or shadows, words that say what they do. It must work from 360 px wide.
