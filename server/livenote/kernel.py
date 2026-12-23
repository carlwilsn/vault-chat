"""The Python process behind one note (server/livenote/runner.ts starts it, sandboxed, one per note).

Commands come in as JSON lines on stdin, events go out as JSON lines on the process's first stdout; the code's own
prints never mix with them (fds 1 and 2 are replaced by pipes). `--analyze` is the other mode: it only parses code
(ast), it never runs any. No third-party imports: the note's environment holds only what the note asked for."""
import ast, base64, builtins, io, json, os, signal, sys, threading, time, traceback

TEXT_MAX = 200_000        # characters of printed output kept per block
BLOB_MAX = 8_000_000      # bytes of one image or HTML output
ROWS, COLS, CELL = 200, 60, 300


def analyze(code):
    """What a block defines (or changes) and what it reads from outside itself, by name. Parsed, never run."""
    try:
        tree = ast.parse(code)
    except SyntaxError as e:
        return {"defs": [], "uses": [], "imports": [], "error": f"{e.msg} (line {e.lineno})"}
    defs, uses, imports = set(), set(), set()

    def root(n):
        while isinstance(n, (ast.Attribute, ast.Subscript, ast.Starred)):
            n = n.value
        return n.id if isinstance(n, ast.Name) else None

    def bound(fn):
        a = fn.args
        out = {x.arg for x in a.posonlyargs + a.args + a.kwonlyargs + [y for y in (a.vararg, a.kwarg) if y]}
        for n in ast.walk(fn):
            if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Store):
                out.add(n.id)
            elif isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) and n is not fn:
                out.add(n.name)
        for n in ast.walk(fn):
            if isinstance(n, ast.Global):
                out -= set(n.names)
        return out

    def visit(n, local, optional):
        if isinstance(n, (ast.Import, ast.ImportFrom)):
            for x in n.names:
                if local is None:
                    defs.add((x.asname or x.name).split(".")[0])
                top = (n.module or "") if isinstance(n, ast.ImportFrom) else x.name
                if top and not optional and not getattr(n, "level", 0):
                    imports.add(top.split(".")[0])
            return
        if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)):
            if not isinstance(n, ast.Lambda):
                if local is None:
                    defs.add(n.name)
                for d in n.decorator_list:
                    visit(d, local, optional)
            for d in n.args.defaults + [d for d in n.args.kw_defaults if d]:
                visit(d, local, optional)
            inner = (local or set()) | bound(n)
            for c in n.body if isinstance(n.body, list) else [n.body]:
                visit(c, inner, optional)
            return
        if isinstance(n, ast.ClassDef):
            if local is None:
                defs.add(n.name)
            inner = (local or set()) | {x.id for x in ast.walk(n) if isinstance(x, ast.Name) and isinstance(x.ctx, ast.Store)}
            for c in n.decorator_list + n.bases + n.body:
                visit(c, inner, optional)
            return
        if isinstance(n, (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)):
            inner = (local or set()) | {x.id for g in n.generators for x in ast.walk(g.target) if isinstance(x, ast.Name)}
            for c in ast.iter_child_nodes(n):
                visit(c, inner, optional)
            return
        if isinstance(n, ast.Try):
            guard = optional or any(h.type is None or "Import" in ast.dump(h.type) or "ModuleNotFound" in ast.dump(h.type) or "'Exception'" in ast.dump(h.type) for h in n.handlers)
            for c in n.body:
                visit(c, local, guard)
            for c in n.handlers + n.orelse + n.finalbody:
                visit(c, local, optional)
            return
        if isinstance(n, ast.Name):
            if local is not None and n.id in local:
                return
            if isinstance(n.ctx, ast.Load):
                if n.id not in defs:
                    uses.add(n.id)
            elif local is None:
                defs.add(n.id)
            return
        if isinstance(n, ast.Assign):  # the value is read before the target is bound
            visit(n.value, local, optional)
            for t in n.targets:
                visit(t, local, optional)
                if not isinstance(t, (ast.Name, ast.Tuple, ast.List)):
                    changed(t, local)
            return
        if isinstance(n, ast.AugAssign):
            r = root(n.target)
            if r and not (local and r in local):
                if r not in defs:
                    uses.add(r)
                defs.add(r)
            visit(n.value, local, optional)
            return
        if isinstance(n, ast.Expr) and isinstance(n.value, ast.Call) and isinstance(n.value.func, ast.Attribute):
            visit(n.value, local, optional)  # `xs.append(1)` on a line of its own changes xs
            changed(n.value.func.value, local)
            return
        for c in ast.iter_child_nodes(n):
            visit(c, local, optional)

    def changed(t, local):
        r = root(t)
        if r and not (local and r in local) and r not in modules:
            if r not in defs:
                uses.add(r)
            defs.add(r)

    modules = {(x.asname or x.name).split(".")[0] for n in ast.walk(tree) if isinstance(n, (ast.Import, ast.ImportFrom)) for x in n.names} | {"plt", "np", "pd", "sns"}
    for n in tree.body:
        visit(n, None, False)
    known = set(dir(builtins)) | {"display", "share", "use", "api"}
    return {"defs": sorted(defs), "uses": sorted(u for u in uses if u not in known), "imports": sorted(imports), "error": None}


def analyze_loop():
    for line in sys.stdin:
        m = json.loads(line)
        print(json.dumps({"id": m["id"], "out": [analyze(c) for c in m["codes"]]}), flush=True)


class Out:
    """Events to the server, one writer at a time; printed text is joined up and capped per block."""

    def __init__(self, fd):
        self.f = os.fdopen(fd, "w", buffering=1, encoding="utf-8", errors="replace")
        self.lock, self.block, self.used, self.dropped, self.buf = threading.RLock(), None, 0, 0, []

    def send(self, **m):
        with self.lock:
            self.f.write(json.dumps(m) + "\n")
            self.f.flush()

    def text(self, name, s):
        with self.lock:
            room = TEXT_MAX - self.used
            keep = s[: max(0, room)]
            self.used += len(keep)
            self.dropped += len(s) - len(keep)
            if keep:
                if self.buf and self.buf[-1][0] == name:
                    self.buf[-1][1].append(keep)
                else:
                    self.buf.append((name, [keep]))

    def flush(self):
        with self.lock:
            for name, parts in self.buf:
                self.send(ev="out", id=self.block, out={"type": "text", "name": name, "text": "".join(parts)})
            self.buf = []

    def data(self, out):
        self.flush()
        self.send(ev="out", id=self.block, out=out)


class Stream(io.TextIOBase):
    encoding = "utf-8"

    def __init__(self, out, name, fd):
        self.out, self.name, self.fd = out, name, fd

    def write(self, s):
        self.out.text(self.name, str(s))
        return len(s)

    def writable(self):
        return True

    def fileno(self):
        return self.fd


def image(kind, b, **more):
    if len(b) > BLOB_MAX:
        return {"type": "text", "name": "stderr", "text": f"[an image of {len(b) // 1_000_000} MB was left out: the limit is {BLOB_MAX // 1_000_000} MB]\n"}
    return {"type": "image", "mime": kind, "data": base64.b64encode(b).decode(), **more}


def html(s):
    if len(s) > BLOB_MAX:
        return {"type": "text", "name": "stderr", "text": f"[an HTML output of {len(s) // 1_000_000} MB was left out: the limit is {BLOB_MAX // 1_000_000} MB]\n"}
    return {"type": "html", "html": s}


def _number(s):
    try:
        float(s)
        return "e" not in s
    except ValueError:
        return False


def table(df):
    """A pandas / polars table as plain cells (the app draws it): the first rows and columns, and its real size."""
    pandas = hasattr(df, "iloc")
    if pandas and not hasattr(df, "columns"):
        df = df.to_frame(name=df.name if df.name is not None else "")
    n, k = df.shape
    part = df.iloc[:ROWS, :COLS] if pandas else df[:ROWS, : min(COLS, k)]
    cell = lambda v: (f"{v:.6g}" if isinstance(v, float) else str(v))[:CELL]
    if pandas:
        index = [cell(v) for v in part.index.tolist()]
        rows = [[cell(v) for v in r] for r in part.itertuples(index=False, name=None)]
    else:
        index, rows = None, [[cell(v) for v in r] for r in part.rows()]
    columns = [str(c) for c in part.columns]
    midnight = " 00:00:00"  # a column of days is dates, as pandas itself prints it
    for cells in ([[r, i] for r in rows] for i in range(len(columns))):
        if all(r[i].endswith(midnight) or r[i] == "NaT" for r, i in cells):
            for r, i in cells:
                r[i] = r[i].removesuffix(midnight)
    if index and all(v.endswith(midnight) for v in index):
        index = [v.removesuffix(midnight) for v in index]
    for i in range(len(columns)):  # 1 under 1.25 is 1.00: a column of numbers has one precision
        real = [r[i] for r in rows if "." in r[i] and "e" not in r[i]]
        if real and all(_number(r[i]) for r in rows):
            d = max(len(v.split(".")[1]) for v in real)
            for r in rows:
                if r[i] not in ("nan", "inf", "-inf"):
                    r[i] = f"{float(r[i]):.{d}f}"
    num = [getattr(t, "kind", "") in "iuf" and getattr(t, "kind", "") != "" if pandas else str(t).startswith(("Int", "UInt", "Float")) for t in part.dtypes]
    return {"type": "table", "columns": columns, "index": index, "rows": rows, "num": num, "shape": [n, k]}


def render(v):
    mod = type(v).__module__.split(".")[0]
    try:
        if mod in ("pandas", "polars") and type(v).__name__ in ("DataFrame", "Series"):
            return table(v if type(v).__name__ == "DataFrame" or mod == "pandas" else v.to_frame())
        if mod == "matplotlib" and hasattr(v, "savefig"):
            return figure(v)
        if mod == "plotly" and hasattr(v, "to_html"):
            return html(v.to_html(include_plotlyjs=True, full_html=False))
        if mod == "PIL" and hasattr(v, "save"):
            b = io.BytesIO()
            v.convert("RGBA").save(b, format="PNG")
            return image("image/png", b.getvalue(), w=v.width, h=v.height)
        for name, kind in (("_repr_png_", "image/png"), ("_repr_jpeg_", "image/jpeg"), ("_repr_svg_", "image/svg+xml"), ("_repr_html_", "html")):
            f = getattr(v, name, None)
            r = f() if callable(f) and not isinstance(v, type) else None
            if r:
                return html(r) if kind == "html" else image(kind, r.encode() if isinstance(r, str) else r)
    except Exception as e:
        return {"type": "text", "name": "stderr", "text": f"[could not draw this {type(v).__name__}: {e}]\n{v!r}\n"}
    s = repr(v)
    return {"type": "text", "name": "result", "text": (s if len(s) <= TEXT_MAX else s[:TEXT_MAX] + " …") + "\n"}


def figure(fig):
    b = io.BytesIO()
    fig.savefig(b, format="png", dpi=192, bbox_inches="tight")
    png = b.getvalue()
    w, h = size(png)
    out = image("image/png", png, w=w // 2, h=h // 2)
    # The same chart for a small place (beside words): drawn smaller, so its own words stay readable there.
    try:
        inches = fig.get_size_inches().copy()
        if out["type"] == "image" and inches[0] > 5:
            fig.set_size_inches(inches[0] * 0.56, inches[1] * 0.8)
            n = io.BytesIO()
            fig.savefig(n, format="png", dpi=192, bbox_inches="tight")
            fig.set_size_inches(inches)
            w, h = size(n.getvalue())
            out["narrow"] = {"data": base64.b64encode(n.getvalue()).decode(), "w": w // 2, "h": h // 2}
    except Exception:  # noqa: BLE001 (the wide one is enough)
        pass
    return out


def size(png):
    return int.from_bytes(png[16:20], "big"), int.from_bytes(png[20:24], "big")


# How a chart looks when the code does not say: the page's own type size, thin lines, no box around it.
MATPLOTLIBRC = """
figure.figsize: 7.4, 3.5
figure.autolayout: True
figure.facecolor: none
axes.facecolor: none
savefig.facecolor: none
font.family: sans-serif
font.sans-serif: Inter Variable, Inter, Helvetica, Arial, Liberation Sans, DejaVu Sans
font.size: 9.5
axes.titlesize: 10.5
axes.titlelocation: left
axes.spines.top: False
axes.spines.right: False
axes.edgecolor: "#8a8a8a"
axes.labelcolor: "#6b6b6b"
axes.linewidth: 0.7
xtick.color: "#8a8a8a"
ytick.color: "#8a8a8a"
xtick.labelcolor: "#6b6b6b"
ytick.labelcolor: "#6b6b6b"
xtick.major.width: 0.7
ytick.major.width: 0.7
lines.linewidth: 1.6
legend.frameon: False
axes.prop_cycle: cycler("color", ["2f6db5", "d1693a", "3f8f5f", "8a63b0", "b8892b", "5a6470"])
"""


def figures(out):
    plt = sys.modules.get("matplotlib.pyplot")
    if plt:
        for i in plt.get_fignums():
            f = plt.figure(i)
            if f.get_axes():
                out.data(figure(f))
        plt.close("all")


class Shared(dict):
    """What another note shared: prices["rent"] or prices.rent."""
    def __getattr__(self, k):
        try:
            return self[k]
        except KeyError:
            raise AttributeError(f"that note shares {', '.join(self) or 'nothing'}, not {k}") from None


def pack(k, v):
    """A shared value as plain JSON: numbers, words, lists, tables. Never a pickle: reading one runs whatever it holds."""
    if hasattr(v, "iloc"):
        t = v.to_frame() if not hasattr(v, "columns") else v
        return {"table": json.loads(t.to_json(orient="table", index=True)), "series": not hasattr(v, "columns")}
    if hasattr(v, "tolist"):
        v = v.tolist()
    try:
        json.dumps(v, allow_nan=True)
    except (TypeError, ValueError):
        raise TypeError(f"share() takes numbers, text, lists, dicts and tables; {k} is a {type(v).__name__}") from None
    return {"value": v}


def unpack(d):
    if "table" not in d:
        return d["value"]
    import pandas as pd
    t = pd.read_json(io.StringIO(json.dumps(d["table"])), orient="table")
    if t.index.name == "index":
        t.index.name = None
    return t.iloc[:, 0] if d.get("series") else t


def between(out):
    """share() and use(): one note's results in another. The server keeps them beside the note that shared them."""
    vault = os.environ.get("NOTE_VAULT", os.getcwd())

    def share(**values):
        out.send(ev="share", id=out.block, values={k: json.dumps(pack(k, v)) for k, v in values.items()})  # as text: 2.0 stays 2.0, a long whole number keeps its digits

    def use(note):
        name = note[:-3] if note.endswith(".md") else note
        for base in (os.getcwd(), vault):
            p = os.path.normpath(os.path.join(base, name + ".files", "shared.json"))
            if p.startswith(vault + os.sep) and os.path.exists(p):
                with open(p, encoding="utf-8") as f:
                    s = f.read()
                out.send(ev="used", id=out.block, note=os.path.relpath(p, vault)[: -len(".files/shared.json")] + ".md", text=s)
                return Shared({k: unpack(json.loads(v)) for k, v in json.loads(s).items()})
        raise FileNotFoundError(f"The note {name} has shared nothing yet: call share(name=value) in it and run it.")

    return share, use


def api(name):
    """A connected service by its name. The server adds the key on its way out: it is never in this process."""
    import urllib.parse, urllib.request

    class Service:
        def get(self, path="/", **params):
            return self.call("GET", path, params)

        def post(self, path="/", json=None, **params):
            return self.call("POST", path, params, json)

        def call(self, method, path, params, body=None):
            q = ("&" if "?" in path else "?") + urllib.parse.urlencode(params) if params else ""
            r = urllib.request.Request(f"http://{name}.service/{path.lstrip('/')}{q}", method=method, data=None if body is None else json.dumps(body).encode(), headers={"content-type": "application/json"} if body is not None else {})
            try:
                with urllib.request.urlopen(r, timeout=60) as f:
                    s = f.read().decode("utf-8", "replace")
            except urllib.error.HTTPError as e:
                raise RuntimeError(f"{name}: {e.code} {e.read()[:500].decode('utf-8', 'replace')}") from None
            try:
                return json.loads(s)
            except ValueError:
                return s

    return Service()


def main():
    out = Out(os.dup(1))
    # Whatever writes to the real stdout / stderr (a C library, a subprocess) still lands in the block.
    for fd, name in ((1, "stdout"), (2, "stderr")):
        r, w = os.pipe()
        os.dup2(w, fd)
        os.close(w)

        def pump(r=r, name=name):
            while b := os.read(r, 65536):
                out.text(name, b.decode("utf-8", "replace"))

        threading.Thread(target=pump, daemon=True).start()
    sys.stdout, sys.stderr = Stream(out, "stdout", 1), Stream(out, "stderr", 2)

    def beat():
        while True:
            time.sleep(0.08)
            out.flush()

    threading.Thread(target=beat, daemon=True).start()
    try:  # on a busy box the app comes first
        os.nice(10)
    except OSError:
        pass
    try:  # a runaway block gets a MemoryError, not the box's memory
        import resource
        room = int(os.environ.get("NOTE_MEMORY_MB", "3072")) << 20
        resource.setrlimit(resource.RLIMIT_DATA, (room, room))
    except (ImportError, ValueError, OSError):
        pass
    try:
        os.makedirs(os.environ["MPLCONFIGDIR"], exist_ok=True)
        with open(os.path.join(os.environ["MPLCONFIGDIR"], "matplotlibrc"), "w") as f:
            f.write(MATPLOTLIBRC)
    except (KeyError, OSError):
        pass
    if os.environ.get("NOTE_PROXY_SOCK"):
        import proxy  # noqa: the way to the public internet from inside the sandbox (server/livenote/proxy.py)
        proxy.start(os.environ["NOTE_PROXY_SOCK"])
    ns = {"__name__": "__main__", "__builtins__": builtins, "display": lambda *vs: [out.data(render(v)) for v in vs] and None, "api": api}
    read, wrote, root = {}, set(), os.environ.get("NOTE_VAULT", "/nowhere") + os.sep

    def opened(ev, args):
        if ev != "open" or not isinstance(args[0], (str, bytes)):
            return
        try:
            p = os.path.abspath(os.fsdecode(args[0]))
            if p.startswith(root) and "__pycache__" not in p and ".files" + os.sep not in p:
                if (isinstance(args[1], str) and set(args[1]) & set("wax+")) or (isinstance(args[2], int) and args[2] & (os.O_WRONLY | os.O_RDWR)):
                    wrote.add(p)
                elif os.path.isfile(p):
                    read[p] = True
        except (ValueError, OSError):
            pass

    sys.addaudithook(opened)
    ns["share"], ns["use"] = between(out)
    sys.modules["__main__"].__dict__.update(ns)
    ns = sys.modules["__main__"].__dict__
    sys._note_show = lambda: figures(out)
    here = os.getcwd()
    sys.path.insert(0, here)
    signal.signal(signal.SIGINT, signal.default_int_handler)
    out.send(ev="ready", python=sys.version.split()[0])
    commands = sys.stdin
    sys.stdin = io.StringIO("")  # input() has nobody to ask: it raises EOFError
    while True:
        try:
            line = commands.readline()
        except KeyboardInterrupt:
            continue
        if not line:
            break
        m = json.loads(line)
        import importlib, importlib.util
        if m["op"] == "missing":  # which of these imports are not here
            importlib.invalidate_caches()
            miss = []
            for name in m["names"]:
                try:
                    if name not in sys.modules and importlib.util.find_spec(name) is None:
                        miss.append(name)
                except (ValueError, ImportError):
                    miss.append(name)
            out.send(ev="missing", id=m["id"], names=miss)
            continue
        out.block, out.used, out.dropped, out.buf = m["id"], 0, 0, []
        read.clear()
        wrote.clear()
        t0, ok = time.time(), True
        try:  # (the note's folder deleted and made again, as git does: this process still stands in the old one)
            if not os.path.samefile(".", here):
                os.chdir(here)
        except OSError:
            try:
                os.chdir(here)
            except OSError:
                pass
        file = f"<block {m['n']}>"
        try:
            tree = ast.parse(m["code"], file)
            last = ast.Expression(tree.body.pop().value) if tree.body and isinstance(tree.body[-1], ast.Expr) and not m["code"].rstrip().endswith(";") else None
            exec(compile(tree, file, "exec"), ns)
            if last is not None:
                v = eval(compile(last, file, "eval"), ns)
                plt = sys.modules.get("matplotlib.pyplot")
                drawn = plt and plt.get_fignums() and any(w in repr(type(v)) + repr(v)[:300] for w in ("matplotlib", "seaborn", "BarContainer"))
                if v is not None and not drawn:  # `df.plot()` hands back its axes: the chart is the output
                    ns["_"] = v
                    out.data(render(v))
            figures(out)
        except BaseException as e:  # noqa: BLE001 (SystemExit and KeyboardInterrupt too: the session goes on)
            ok = False
            out.flush()
            try:
                figures(out)
            except BaseException:  # noqa: BLE001
                pass
            lines, src = [], m["code"].split("\n")
            if isinstance(e, SyntaxError) and e.filename == file:
                lines = [{"line": e.lineno or 1, "text": (e.text or "").rstrip()}]
            else:
                for f in traceback.extract_tb(e.__traceback__):
                    if f.filename == file:
                        lines.append({"line": f.lineno, "text": src[f.lineno - 1] if f.lineno and f.lineno <= len(src) else ""})
                    elif f.filename.startswith("<block "):
                        lines.append({"block": int(f.filename[7:-1]), "line": f.lineno, "text": ""})
            name = "Stopped" if isinstance(e, KeyboardInterrupt) else type(e).__name__
            msg = "you stopped it" if name == "Stopped" else (e.msg if isinstance(e, SyntaxError) else str(e))
            tb = "" if name == "Stopped" else "".join(x for x in traceback.format_exception(e) if __file__ not in x)
            out.data({"type": "error", "name": name, "message": msg[:4000], "lines": lines[:20], "trace": tb[-12000:]})
        # The pipes' readers get a moment with what a subprocess wrote last.
        time.sleep(0.02)
        out.flush()
        if out.dropped:
            out.data({"type": "text", "name": "stderr", "text": f"[{out.dropped:,} more characters were printed and left out]\n"})
        # The files it stands on: read here and not written by itself. When one changes, the page says so.
        files = [p for p in list(read) if p not in wrote][:200]
        if files:
            out.send(ev="read", id=m["id"], files=files)
        out.send(ev="done", id=m["id"], ok=ok, ms=round((time.time() - t0) * 1000))


if __name__ == "__main__":
    analyze_loop() if "--analyze" in sys.argv else main()
