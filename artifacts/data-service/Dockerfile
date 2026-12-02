# Build context must be the repo root (needs ../../data/v3), e.g.:
#   docker build -f artifacts/data-service/Dockerfile -t munim-data-service .
FROM python:3.13-slim

WORKDIR /app

COPY artifacts/data-service/requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY artifacts/data-service/ ./
# data/v3 is the whole universe (the legacy data/*.csv set was retired
# 8-Sep-2026 — there is no DATA_DIR any more).
COPY data/v3/ /app/data/v3/

# v3.py resolves its data dir via a path relative to its own file location —
# that default assumes the original repo layout (artifacts/data-service/v3.py,
# 3 levels above data/v3). This Dockerfile flattens data-service into /app
# directly, breaking that relative math, so it must be set explicitly.
ENV DATA_V3_DIR=/app/data/v3
ENV PORT=8099
EXPOSE 8099

CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8099"]
