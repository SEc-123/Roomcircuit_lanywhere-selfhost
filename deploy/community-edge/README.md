# HTTPS for RoomCircuit Community

This setup uses [Caddy 2.11.9](https://github.com/caddyserver/caddy/releases/tag/v2.11.9) on x86-64 Linux with systemd. It serves the community website, WebSocket and Switch API on TCP 443. Port 80 stays available to other services. The installer checks the official SHA-512 digest and installs Caddy's [Apache 2.0 license](https://github.com/caddyserver/caddy/blob/v2.11.9/LICENSE) beside the executable.

## Set up the server

1. Choose a stable public IPv4 address or a DNS name you control. For DNS, point all advertised addresses at this server. Allow incoming TCP 443 directly to Caddy, outbound HTTPS and DNS. Leave the existing port 80 configuration alone. [TLS-ALPN-01 validation](https://letsencrypt.org/docs/challenge-types/#tls-alpn-01) needs the original TLS handshake to reach Caddy.
2. Bind the community service to `127.0.0.1:11465`. Set its `ROOMCIRCUIT_ORIGIN` to `https://` followed by your chosen address. Use the same host in your clients. Keep the database and the relay key outside the web directory.
3. In a root shell, enter this directory. Replace the example address with your host. The installer stages the files without starting Caddy. To use a downloaded release, append its local `caddy_2.11.9_linux_amd64.tar.gz` path to the install command.

   ```sh
   host=203.0.113.10
   bash install.sh "$host"
   systemctl daemon-reload
   systemd-analyze verify /etc/systemd/system/roomcircuit-community-edge.service
   curl --fail --silent --show-error http://127.0.0.1:11465/healthz
   ss -lntp 'sport = :443'
   ```

4. If another service uses TCP 443, arrange its handover and keep its rollback instructions. Start Caddy when the port is free. The first start registers an ACME account and requests a public certificate from Let's Encrypt. Review the [subscriber agreement](https://letsencrypt.org/repository/) before starting.

   ```sh
   systemctl enable --now roomcircuit-community-edge
   journalctl -u roomcircuit-community-edge -n 40 --no-pager
   ```

5. Wait for issuance to finish. Confirm that the site returns HTTP 200 with a trusted certificate. Then open the same HTTPS URL on a phone using an external network.

   ```sh
   curl --noproxy '*' --connect-to "$host:443:127.0.0.1:443" \
       --fail --silent --show-error --max-time 10 --output /dev/null \
       --write-out '%{http_code}\n' "https://$host/"
   ```

## Keep HTTPS working

Caddy renews the [160-hour certificate](https://letsencrypt.org/2026/01/15/6day-and-ip-general-availability) automatically. Keep TCP 443 reachable and preserve the private account and certificate data in `/var/lib/roomcircuit-community-edge` across upgrades. Monitor the served certificate's remaining lifetime. Investigate any renewal failure or less than 24 hours remaining in the service journal.

For a Caddyfile-only change, run `systemctl reload roomcircuit-community-edge` and check the journal. Restart after changing the host or executable. To return TCP 443 to a previous service, run `systemctl disable --now roomcircuit-community-edge`, restore the previous listener and check its endpoint.
