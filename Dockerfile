# Stage 1: build the static pages from content/ and src/
FROM python:3.13-alpine AS build
WORKDIR /site
COPY build.py ./
COPY content ./content
COPY src ./src
RUN python3 build.py
# the commit this image was built from; the dashboard reads it to know what is live
ARG REVISION=dev
RUN echo "$REVISION" > dist/version.txt

# Stage 2: serve them with nginx running as a non-root user on port 8080
FROM nginxinc/nginx-unprivileged:1.29-alpine
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /site/dist /usr/share/nginx/html
LABEL site=artportfolio
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO /dev/null http://127.0.0.1:8080/ || exit 1
