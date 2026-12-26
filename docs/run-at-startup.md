# Run at startup

Wake Bell must be running to ring. Find the two paths you need first:

```sh
command -v node
command -v wakebell
```

## macOS

Save this as `~/Library/LaunchAgents/wakebell.plist`, with your two paths:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>wakebell</string>
  <key>ProgramArguments</key>
  <array>
    <string>/path/to/node</string>
    <string>/path/to/wakebell</string>
    <string>start</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>/tmp/wakebell.log</string>
  <key>StandardErrorPath</key><string>/tmp/wakebell.log</string>
</dict>
</plist>
```

```sh
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/wakebell.plist   # on
launchctl bootout gui/$(id -u)/wakebell                                  # off
```

## Linux

Save this as `~/.config/systemd/user/wakebell.service`, with your two paths:

```ini
[Unit]
Description=Wake Bell

[Service]
ExecStart=/path/to/node /path/to/wakebell start
Restart=on-failure

[Install]
WantedBy=default.target
```

```sh
systemctl --user enable --now wakebell
journalctl --user -u wakebell -f          # what rang
loginctl enable-linger                    # keep it on after you log out
```

## Windows

Create a task in Task Scheduler that runs `wakebell start` when you log on.

## Commands

A bell that runs a command gets the environment of Wake Bell, and one started by the system has a short `PATH`. Use the full path of the program in those bells.
