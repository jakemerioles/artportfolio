# Dashboard backend. Python standard library only, so there is nothing to install.
FROM python:3.13-alpine
RUN adduser -D -u 10001 app && mkdir /data && chown app /data
WORKDIR /app
COPY server.py ./
COPY static ./static
USER 10001
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1
LABEL site=artportfolio
EXPOSE 8000 8001
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO /dev/null http://127.0.0.1:8000/healthz || exit 1
CMD ["python3", "server.py"]
