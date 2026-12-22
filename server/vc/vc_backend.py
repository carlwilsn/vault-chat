"""matplotlib's backend in a `.vc` note: Agg, and show() puts the open figures in the page."""
import sys
from matplotlib.backends.backend_agg import FigureCanvasAgg as FigureCanvas, new_figure_manager  # noqa: F401
from matplotlib.backend_bases import FigureManagerBase as FigureManager  # noqa: F401


def show(*_a, **_k):
    sys._vc_show()
