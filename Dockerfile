FROM python:3.13-slim
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY gcode.py server.py ./
COPY web ./web
# aiohttp serves a .gz sibling to browsers that accept it: three.js is 265 kB instead of 1.3 MB
RUN find web \( -name "*.js" -o -name "*.html" \) -exec gzip -9 -k {} +
ENV PORT=8765 CACHE_DIR=/data PYTHONUNBUFFERED=1
RUN useradd --system --uid 10001 moonlink && mkdir -p /data && chown moonlink /data
USER moonlink
VOLUME /data
EXPOSE 8765
HEALTHCHECK --interval=60s --timeout=5s \
  CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8765/api/state', timeout=4)"
CMD ["python", "server.py"]
