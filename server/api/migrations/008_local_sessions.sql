-- Sessions of the local console (http://127.0.0.1:8081 on the Docker host, localConsole.ts) work only there, and
-- the others only on the tailnet listener: cookies are scoped by host, not port, so another web server on the
-- Docker host's loopback could be sent the console's cookie (auth.ts sessionUser).
ALTER TABLE sessions ADD COLUMN scope text NOT NULL DEFAULT 'main' CHECK (scope IN ('main', 'local'));
