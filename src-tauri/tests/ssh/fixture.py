import asyncio
import os
import sys

import asyncssh


class TestServer(asyncssh.SSHServer):
    attempts = 0
    connections = set()

    def connection_made(self, conn):
        self.connections.add(conn)

    def password_auth_supported(self):
        return True

    def validate_password(self, username, password):
        TestServer.attempts += 1
        return username == 'demo' and password == secret and TestServer.attempts != 2


async def handle(process):
    if process.command is None:
        for byte in '终端已连接🙂'.encode():
            process.stdout.write(bytes([byte]))
            await asyncio.sleep(0.005)
        await process.stdin.read()
        return
    if process.command == 'failure':
        process.stderr.write(b'archive failed')
        process.exit(3)
        return
    process.stdout.write(b'OK\n')
    process.exit(0)


async def main():
    key = asyncssh.generate_private_key('ssh-ed25519')
    async with await asyncssh.create_server(
        TestServer, '127.0.0.1', 0, server_host_keys=[key],
        process_factory=handle, encoding=None,
        sftp_factory=lambda channel: asyncssh.SFTPServer(channel, chroot=os.fsencode(os.getcwd())),
    ) as server:
        print(server.get_port(), key.export_public_key().split()[1].decode(), flush=True)
        await asyncio.to_thread(sys.stdin.readline)
        for connection in TestServer.connections:
            connection.abort()


secret = sys.stdin.readline().strip()
if sys.platform == "win32":
    asyncio.run(main(), loop_factory=asyncio.SelectorEventLoop)
else:
    asyncio.run(main())
