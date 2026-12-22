"""matplotlib's backend in a `.vc` note: Agg, and show() puts the open figures in the page."""
import logging, os, sys
from matplotlib.backends.backend_agg import FigureCanvasAgg as FigureCanvas, new_figure_manager  # noqa: F401
from matplotlib.backend_bases import FigureManagerBase as FigureManager  # noqa: F401


def show(*_a, **_k):
    sys._note_show()


# The page's own typeface, when the box has it (server/livenote/runner.ts looks); never a word about fonts in the output.
logging.getLogger("matplotlib.font_manager").setLevel(logging.ERROR)
if os.path.exists(os.environ.get("NOTE_FONT", "")):
    from matplotlib import font_manager
    font_manager.fontManager.addfont(os.environ["NOTE_FONT"])
