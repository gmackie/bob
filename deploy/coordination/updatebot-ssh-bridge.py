#!/usr/bin/python3
"""The SSH login's only command. One bounded request and one result per connection."""
import os
import socket
import sys


def main():
    if os.environ.get("SSH_ORIGINAL_COMMAND") or sys.stdin.isatty():
        raise ValueError("An Updatebot request must be supplied on stdin")
    if sys.argv[1:] == ["--runner"]:
        endpoint = "/run/updatebot-bob-transport.sock"
    elif not sys.argv[1:]:
        endpoint = "/run/bob-updatebot-supervisor.sock"
    else:
        raise ValueError("Invalid transport endpoint")
    body = sys.stdin.buffer.read(32769)
    if not 0 < len(body) <= 32768:
        raise ValueError("Invalid Updatebot request size")
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as connection:
        connection.settimeout(60)
        connection.connect(endpoint)
        connection.sendall(body)
        connection.shutdown(socket.SHUT_WR)
        with connection.makefile("rb") as output:
            reply = output.read(32769)
    if not 0 < len(reply) <= 32768:
        raise ValueError("Bob returned no usable receipt")
    sys.stdout.buffer.write(reply)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError) as error:
        sys.exit(str(error))
