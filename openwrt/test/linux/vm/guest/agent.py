"""Runs the driver's commands in the machine, over a virtio serial port: no network is needed. A line is a message in JSON.

from the driver: {"id", "cmd", "limit"}      a shell command and its seconds
to the driver:   {"hello": boot id}          once after the start
                 {"id", "out": base64}, {"id", "rc"}   rc 124: the time was up
"""
import base64, json, os, select, signal, subprocess, time

port = os.open("/dev/virtio-ports/segap.ctl", os.O_RDWR)


def send(**m):
    data = json.dumps(m).encode() + b"\n"
    while data:
        data = data[os.write(port, data):]


def run(m):
    p = subprocess.Popen(["bash", "-c", m["cmd"]], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                         start_new_session=True, env={"PATH": "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", "HOME": "/root", "LC_ALL": "C.UTF-8"})
    end, late = time.monotonic() + m.get("limit", 60), False
    out = p.stdout.fileno()
    ended = None
    while True:
        ready = select.select([out], [], [], 0.2)[0]
        if ready:
            data = os.read(out, 32768)
            if not data:
                break
            send(id=m["id"], out=base64.b64encode(data).decode())
        # A program the command left in the background may hold the output open: don't wait for that one.
        if p.poll() is not None and not ready:
            ended = ended or time.monotonic()
            if time.monotonic() - ended > 0.3:
                break
        if time.monotonic() > end:
            late = True
            os.killpg(p.pid, signal.SIGKILL)
            break
    rc = p.wait()
    send(id=m["id"], rc=124 if late else rc)


send(hello=open("/proc/sys/kernel/random/boot_id").read().strip())
buf = b""
while True:
    data = os.read(port, 65536)
    if not data:
        time.sleep(0.2)  # the driver is not connected
        continue
    buf += data
    while b"\n" in buf:
        line, buf = buf.split(b"\n", 1)
        try:
            m = json.loads(line)
        except ValueError:
            continue
        run(m)
