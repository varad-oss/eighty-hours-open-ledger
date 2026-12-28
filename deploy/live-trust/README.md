# The trust list the live site uses

Copies of two public files as deployed: the State of Juniper's pinned list (public keys, vouchers, addresses) and the
hash each site pins it by. The files under `sites/` hold development keys, so they differ from the live ones. To compare:

```sh
curl -s https://ohl-juniper-coverage.pages.dev/trust/anchors.hosted.json | diff - deploy/live-trust/anchors.hosted.json
```
