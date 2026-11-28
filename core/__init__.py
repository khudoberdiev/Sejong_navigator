# AI-generated — to be rewritten by me
"""Shared interface for every Sejong Navigator server.

Both ``api/`` (FastAPI) and ``server/`` (raw TCP) must call ONLY these five
functions. They must not touch ``index/``, ``ml/`` or ``data/`` themselves.
That way both servers always return the same results.

    from core import search, route, suggest, calendar_answer, calendar_topic
"""
from core.calendar import answer as calendar_answer
from core.calendar import topic_answer as calendar_topic
from core.navigator import route, search, suggest

__all__ = ["search", "route", "suggest", "calendar_answer", "calendar_topic"]
