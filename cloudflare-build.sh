#!/bin/sh
# cloudflare-build.sh — v03, 2026-12-04 (v03: demo redirects, Cloudflare-only); v02 same day (v01 2026-11-22, the move off Netlify; v02 adds the Cloudflare-only headers)
#
# keepprz.com is plain HTML with no build step. Netlify published the repo root
# and hid its own files. Cloudflare Pages publishes every file in the output
# folder, so this copies the site into _site/ and leaves the working files out
# (wrangler.toml, functions/, lib/, netlify/, dotfiles, parked folders).
# Cloudflare Pages build command:  sh cloudflare-build.sh     Output folder: _site
set -e
rm -rf _site
mkdir _site
for item in *; do
  case "$item" in
    _site|functions|lib|netlify|netlify.toml|wrangler.toml|cloudflare-build.sh|_to_delete|_mockups|node_modules|supabase-functions) ;;
    *) cp -R "$item" _site/ ;;
  esac
done
# Cloudflare-only header rules (2026-12-04). Netlify misreads a host-prefixed rule and
# "!" removals, so they live here, appended to the copy Cloudflare publishes.
# The "!" removal goes INSIDE the existing /* block: a second /* block replaces the first
# on Cloudflare (it dropped Strict-Transport-Security, 2026-12-04).
awk '{print} /^  Strict-Transport-Security:/{print "  ! Access-Control-Allow-Origin"}' _site/_headers > _site/_headers.tmp && mv _site/_headers.tmp _site/_headers
cat >> _site/_headers <<'HDR'

# The pages.dev address is a second copy of the site: never let it be indexed.
https://keepprz.pages.dev/*
  X-Robots-Tag: noindex
https://:branch.keepprz.pages.dev/*
  X-Robots-Tag: noindex
HDR
echo "cloudflare-build: $(find _site -type f | wc -l | tr -d ' ') files in _site/"

# v03 (2026-12-04, Jason: "get rid of the direct booking demo"): the demo is off the site, files kept.
# Netlify gets these as forced rules in netlify.toml; a plain line in the repo _redirects would win there and not fire.
cat >> _site/_redirects <<'RED'

/demo/*     /str/   301
/demo       /str/   301
/demo-v1/*  /str/   301
/demo-v1    /str/   301
RED
