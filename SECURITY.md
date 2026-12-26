# Security

## Report a problem

Please do not open a public issue. Use [a private report](https://github.com/VictorlBueno/wakebell/security/advisories/new) and say how to reproduce it. Only the latest version gets fixes.

## What Wake Bell protects

- **The API** listens on `127.0.0.1` and asks for a random key, made on the first start. It also refuses requests with a foreign `Host`, which is how a web page would reach a local program.
- **Your agent** can tell a real call from a false one: each is signed, with the time inside.
- **The files** in `~/.wakebell` can only be read by your user on macOS and Linux. On Windows they get the permissions of your user folder.
- **Header values** in `call.headers`, often a password, are never shown again by the API.

## What it does not

- **Whoever holds the key can do everything**: see and change all bells, and make Wake Bell send a `POST` to any address this computer reaches. Give it only to agents you trust.
- **With `--allow-commands`, whoever holds the key can run any program as you.** An agent that reads untrusted text, such as web pages or e-mails, may be tricked into it. Leave it off unless you need it.
- **Nothing is encrypted on the disk.** Put a reference in the payload, not the secret itself.
- **With `--host`, the key travels in clear text.** Put a server with HTTPS in front of it, or use a private network.

A payload comes back exactly as it was written. If other people's text may end up in it, your agent should read it as data, not as orders.
