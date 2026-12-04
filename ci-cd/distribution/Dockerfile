FROM nginx:stable-alpine

COPY default.conf /etc/nginx/conf.d/default.conf
COPY --from=vite-artifact /dist/ /srv/vite/
