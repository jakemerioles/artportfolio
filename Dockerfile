# Stage 1: build the static pages from content/ and src/
FROM python:3.13-alpine AS build
WORKDIR /site
COPY build.py ./
COPY content ./content
COPY src ./src
RUN python3 build.py

# Stage 2: serve them with nginx
FROM nginx:1.29-alpine
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /site/dist /usr/share/nginx/html
EXPOSE 80
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO /dev/null http://127.0.0.1/ || exit 1
