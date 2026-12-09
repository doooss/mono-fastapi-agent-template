#!/bin/sh
set -eu

PORT="${PORT:-8080}"
API_UPSTREAM="${API_UPSTREAM:-}"
API_UPSTREAM="${API_UPSTREAM%/}"

case "$PORT" in
  ''|*[!0-9]*)
    echo "invalid PORT: $PORT" >&2
    exit 1
    ;;
esac

if [ -n "$API_UPSTREAM" ]; then
  case "$API_UPSTREAM" in
    http://*|https://*) ;;
    *)
      echo "invalid API_UPSTREAM (must start with http:// or https://): $API_UPSTREAM" >&2
      exit 1
      ;;
  esac
  authority="${API_UPSTREAM#*://}"
  if [ -z "$authority" ] || ! printf '%s\n' "$authority" | grep -Eq '^[]A-Za-z0-9._:[-]+$'; then
    echo "invalid API_UPSTREAM (must be origin only host[:port], e.g. http://api:3000): $API_UPSTREAM" >&2
    exit 1
  fi
fi

cat > /etc/nginx/conf.d/default.conf <<EOF
server {
    listen ${PORT};
    server_name _;
    root /usr/share/nginx/html;
    index index.html;

    gzip on;
    gzip_types text/plain text/css application/json application/javascript text/xml application/xml text/javascript image/svg+xml;

    location /assets/ {
        expires 1y;
        add_header Cache-Control "public, immutable";
    }
EOF

if [ -n "$API_UPSTREAM" ]; then
  cat >> /etc/nginx/conf.d/default.conf <<EOF

    location /v1/ {
        proxy_pass ${API_UPSTREAM};
        proxy_http_version 1.1;
        proxy_ssl_server_name on;
        proxy_set_header Host \$proxy_host;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_set_header Connection "";
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 3600s;
    }
EOF
fi

cat >> /etc/nginx/conf.d/default.conf <<'EOF'

    location / {
        try_files $uri $uri/ /index.html;
    }
}
EOF
