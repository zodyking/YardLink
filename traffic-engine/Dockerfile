# Two images from one file:
#   default (last stage, "engine"): small Python image. NYC DOT sensors and
#     511NY incidents. No browser, no Playwright.
#   "browser": adds Playwright/Chromium for the experimental, authorized-use-
#     only Google browser collector. Build with `--target browser` only if you
#     have permission to use it (see README).

FROM mcr.microsoft.com/playwright/python:v1.57.0-noble AS browser
WORKDIR /app
COPY requirements.txt requirements-browser.txt ./
RUN pip install --no-cache-dir -r requirements-browser.txt && mkdir -p /data && chown pwuser:pwuser /data && chmod 700 /data
COPY app ./app
USER pwuser
ENV YLTE_DATA=/data PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 HOME=/tmp XDG_CACHE_HOME=/tmp/cache
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8080/healthz', timeout=3).read()"
CMD ["uvicorn","app.main:app","--host","0.0.0.0","--port","8080","--workers","1","--limit-concurrency","32","--timeout-keep-alive","5","--no-access-log"]

FROM python:3.12-slim AS engine
WORKDIR /app
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt \
    && useradd --system --uid 10001 --home-dir /nonexistent --shell /usr/sbin/nologin engine \
    && mkdir -p /data && chown engine:engine /data && chmod 700 /data
COPY app ./app
USER engine
ENV YLTE_DATA=/data PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 HOME=/tmp XDG_CACHE_HOME=/tmp/cache
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8080/healthz', timeout=3).read()"
CMD ["uvicorn","app.main:app","--host","0.0.0.0","--port","8080","--workers","1","--limit-concurrency","32","--timeout-keep-alive","5","--no-access-log"]
