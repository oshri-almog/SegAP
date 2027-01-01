"""The driver of the virtual machine: makes its disk, starts it for every test and says how the tests went. See README.md.

VM_STOP=1 ends a test at its first FAIL, so that the logs show the state then.

usage (by run.sh): vm.py <cache folder> prepare | <segap package> [test ...] | <segap package> serve [bare]
                   vm.py sh <command>    in a second shell of the container, while "serve" runs
"""
import base64, hashlib, json, os, re, shutil, signal, socket, subprocess, sys, threading, time

HERE = os.path.dirname(os.path.abspath(__file__))
OPENWRT = os.path.abspath(os.path.join(HERE, "../../.."))
LOGS = os.environ.get("VM_LOGS", os.path.join(OPENWRT, "segapd/dist/vm"))
WORK = "/tmp/vm"

# Debian's image "generic" has the full kernel; the cloud kernel of "genericcloud" lacks mac80211_hwsim.
IMAGE = "debian-13-generic-amd64-20261217-2695.qcow2"
IMAGE_URL = "https://cloud.debian.org/images/cloud/trixie/20261217-2695/"
IMAGE_SHA512 = "9f1a8c1fbca490070086a4c815400a9e6da6815aabe14cc855f295177feb51b4d24eb88beeafcd8979231f7b0571b03cea264aa4a1c4eb8e18fcbcf8fb953c96"

CPU = ["-machine", "q35,accel=kvm", "-cpu", "host"]
MEMORY = "1200"  # MB; with QEMU's own part the machine stays under 1300
# (modules-load: /lab can only be mounted once this driver has found it.)
KERNEL = "root=/dev/vda1 ro net.ifnames=0 console=hvc0 loglevel=4 mitigations=off apparmor=0 modules-load=9pnet_virtio"
# Two cables: the Pi's eth0 to the home network, eth1 to a second one. The other ends are cards of the same machine, which
# guest/boot.sh moves into network namespaces.
CARDS = [("eth0", 0, "02:00:00:00:01:00"), ("eth1", 1, "02:00:00:00:01:01"), ("home", 0, "02:00:00:00:02:00"), ("lan2", 1, "02:00:00:00:02:01")]


def die(text):
    sys.exit("vm.py: " + text)


def run(*args, **kw):
    return subprocess.run(args, check=True, **kw)


class Machine:
    """A running QEMU. Commands go over a virtio serial port, so they work also while the network is cut."""

    def __init__(self, disk, boot, folder, share, extra=(), cables=("eth0",), kernel=KERNEL):
        self.folder, self.lock, self.buf, self.boot = folder, threading.Lock(), b"", None
        os.makedirs(folder, exist_ok=True)
        self.console = os.path.join(folder, "console.log")
        for name in ("ctl", "host", "qmp"):
            if os.path.exists(f"{folder}/{name}"):
                os.unlink(f"{folder}/{name}")
        args = ["qemu-system-x86_64", "-nodefaults", "-no-user-config", "-display", "none", "-smp", "2", "-m", MEMORY]
        # The kernel is started directly: GRUB reads it slowly. And there is no serial port: under nested virtualization
        # (Docker Desktop) each letter on it costs milliseconds. The console is virtio's.
        args += ["-kernel", boot + ".vmlinuz", "-initrd", boot + ".initrd", "-append", kernel]
        args += CPU if os.path.exists("/dev/kvm") else ["-machine", "q35,accel=tcg", "-cpu", "max"]
        # All of the memory at once, in big pages where the host has them: each first touch from inside is slow.
        args += ["-object", f"memory-backend-ram,id=ram,size={MEMORY}M,prealloc=on", "-machine", "memory-backend=ram"]
        args += ["-drive", f"file={disk},if=virtio,cache=unsafe,discard=unmap", "-device", "virtio-rng-pci",
                 "-chardev", f"file,id=console,path={self.console},append=on", "-device", "virtio-serial-pci", "-device", "virtconsole,chardev=console", "-qmp", f"unix:{folder}/qmp,server=on,wait=off",
                 "-virtfs", f"local,path={share},mount_tag=lab,security_model=none,readonly=on"]
        for name in ("ctl", "host"):
            args += ["-chardev", f"socket,id={name},path={folder}/{name},server=on,wait=off",
                     "-device", f"virtserialport,chardev={name},name=segap.{name}"]
        args += list(extra)
        self.qemu = subprocess.Popen(args, stderr=open(f"{folder}/qemu.log", "ab"), stdin=subprocess.DEVNULL)
        self.ctl, self.host = self._connect("ctl"), self._connect("host")
        self.qmp = self._connect("qmp").makefile("rwb", buffering=0)
        self.qmp.readline()
        self._qmp("qmp_capabilities")
        if "-netdev" in extra and "hubport,id=n-eth0,hubid=0" in extra:
            for name, _, _ in CARDS:
                self.cable(name, name not in ("eth0", "eth1") or name in cables)
        threading.Thread(target=self._serve, daemon=True).start()

    def _connect(self, name):
        for _ in range(200):
            s = socket.socket(socket.AF_UNIX)
            try:
                s.connect(f"{self.folder}/{name}")
                return s
            except OSError:
                s.close()
                if self.qemu.poll() is not None:
                    break
                time.sleep(0.05)
        die("QEMU doesn't start: " + open(f"{self.folder}/qemu.log", errors="replace").read()[-2000:])

    def _qmp(self, command, **args):
        with self.lock:
            self.qmp.write(json.dumps({"execute": command, "arguments": args}).encode() + b"\n")
            while True:
                line = self.qmp.readline()
                if not line:
                    raise EOFError("QEMU is gone")
                answer = json.loads(line)
                if "return" in answer:
                    return answer["return"]
                if "error" in answer:
                    raise RuntimeError(answer["error"]["desc"])

    def cable(self, name, on):
        self._qmp("set_link", name=name, up=on)

    def reset(self):
        """The power goes off and on: what the machine hadn't written to its disk is lost."""
        self._qmp("system_reset")

    def _serve(self):
        """Answers `host <request>` of a test inside the machine."""
        for line in self.host.makefile("rb"):
            words = line.decode(errors="replace").split()
            try:
                if len(words) == 3 and words[0] == "cable" and words[2] in ("on", "off"):
                    self.cable(words[1], words[2] == "on")
                    answer = "ok"
                elif words == ["reset"]:
                    self.reset()
                    continue
                else:
                    answer = "error: what is " + " ".join(words)
            except Exception as e:
                answer = f"error: {e}"
            try:
                self.host.sendall(answer.encode() + b"\n")
            except OSError:
                return

    def _message(self, deadline):
        """The next line of the agent; None: the time is up. Raises EOFError when QEMU is gone."""
        while b"\n" not in self.buf:
            left = deadline - time.time()
            if left <= 0:
                return None
            self.ctl.settimeout(left)
            try:
                data = self.ctl.recv(65536)
            except socket.timeout:
                return None
            if not data:
                raise EOFError("the machine has ended")
            self.buf += data
        line, self.buf = self.buf.split(b"\n", 1)
        try:
            m = json.loads(line)
        except ValueError:
            return {}  # half a line from before a reset
        if "hello" in m:
            self.boot = m["hello"]
        return m

    def wait_boot(self, seconds=200):
        """Waits until the agent says that a machine that has just been switched on is ready."""
        deadline = time.time() + seconds
        while (m := self._message(deadline)) is not None:
            if "hello" in m:
                return True
        return False

    def no_start(self):
        lines = re.sub(r"\x1b\[[0-9;?]*[a-zA-Z]", "", open(self.console, errors="replace").read()).splitlines()
        return f"the machine doesn't start; see {self.console}\n" + "\n".join([x for x in lines if "FAILED" in x] or lines[-5:])

    def sh(self, command, seconds=60, show=None):
        """Runs a shell command as root. Gives (code, output); the code is None when the time was up, "boot" when the
        machine started anew meanwhile."""
        number = str(time.monotonic_ns())
        self.ctl.settimeout(20)
        self.ctl.sendall(json.dumps({"id": number, "cmd": command, "limit": seconds}).encode() + b"\n")
        out, deadline = b"", time.time() + seconds + 15
        while (m := self._message(deadline)) is not None:
            if "hello" in m:
                return "boot", out.decode(errors="replace")
            if m.get("id") != number:
                continue
            if "out" in m:
                data = base64.b64decode(m["out"])
                out += data
                if show:
                    show(data)
            if "rc" in m:
                return m["rc"], out.decode(errors="replace")
        return None, out.decode(errors="replace")

    def off(self):
        """Shuts down in order, so that everything is on the disk."""
        try:
            self.sh("systemctl --no-block poweroff", 10)
        except (EOFError, OSError):
            pass
        try:
            self.qemu.wait(60)
        except subprocess.TimeoutExpired:
            self.kill()
            return False
        return True

    def kill(self):
        self.qemu.kill()
        self.qemu.wait()


def overlay(base, name):
    path = f"{WORK}/{name}.qcow2"
    if os.path.exists(path):
        os.unlink(path)
    run("qemu-img", "create", "-q", "-f", "qcow2", "-b", base, "-F", "qcow2", path)
    return path


def cards():
    out = []
    for name, wire, mac in CARDS:
        out += ["-netdev", f"hubport,id=n-{name},hubid={wire}", "-device", f"virtio-net-pci,netdev=n-{name},id={name},mac={mac}"]
    return out


def sha512(path):
    h = hashlib.sha512()
    with open(path, "rb") as f:
        while data := f.read(1 << 20):
            h.update(data)
    return h.hexdigest()


def base_image(cache):
    path = f"{cache}/{IMAGE}"
    if not os.path.exists(path):
        print(f"downloading {IMAGE}", flush=True)
        part = path + ".part"
        run(sys.executable, "-c", "import sys, urllib.request as u; u.urlretrieve(sys.argv[1], sys.argv[2])", IMAGE_URL + IMAGE, part)
        if sha512(part) != IMAGE_SHA512:
            os.unlink(part)
            die(f"{IMAGE} has another checksum than the one in vm.py")
        os.rename(part, path)
    return path


def depends():
    text = open(f"{OPENWRT}/package/linux/debian/control.in").read()
    return re.search(r"^Depends: (.*)$", text, re.M).group(1).replace(",", "").split()


def prepared(cache, share):
    """The disk every run starts from, and its kernel: Debian with NetworkManager and the tools, without SegAP. It is made
    again when what it is made of changes."""
    recipe = open(f"{HERE}/guest/prepare.sh", "rb").read() + " ".join([IMAGE_SHA512] + depends()).encode()
    path = f"{cache}/prepared-{hashlib.sha256(recipe).hexdigest()[:12]}"
    if os.path.exists(path + ".qcow2"):
        return path
    base = base_image(cache)
    if sha512(base) != IMAGE_SHA512:
        os.unlink(base)
        die(f"{IMAGE} in the volume was damaged; it is deleted now: start again")
    print("making the machine's disk (5 to 15 minutes)", flush=True)
    boot, part, packages = f"{WORK}/first", f"{cache}/prepared.part", f"{cache}/guest-apt"
    first_kernel(base, boot)
    run("qemu-img", "create", "-q", "-f", "qcow2", "-b", base, "-F", "qcow2", part, "8G")
    os.makedirs(packages, exist_ok=True)
    folder = f"{LOGS}/prepare"
    shutil.rmtree(folder, ignore_errors=True)
    log = f"{folder}/output.txt"
    # In place of its services systemd runs one command. The image's own first steps (cloud-init) stay out.
    command = ("mkdir -p /lab && mount -t 9p -o trans=virtio,ro lab /lab && bash /lab/guest/prepare.sh > /dev/virtio-ports/segap.log 2>&1;"
               " sync; systemctl --no-block poweroff")
    m = Machine(part, boot, folder, share, [
        "-chardev", f"file,id=log,path={log}", "-device", "virtserialport,chardev=log,name=segap.log",
        "-virtfs", f"local,path={packages},mount_tag=cache,security_model=none",
        "-netdev", "user,id=net", "-device", "virtio-net-pci,netdev=net"],
        kernel=f"{KERNEL} cloud-init=disabled systemd.run=\"/bin/sh -c '{command}'\" systemd.run_success_action=none systemd.run_failure_action=none")
    try:
        m.qemu.wait(1080)
    except subprocess.TimeoutExpired:
        m.kill()
    text = open(log, errors="replace").read()
    if "THE DISK IS READY" not in text:
        die(f"the disk could not be made; see {folder}\n" + text[-3000:])
    for f in os.listdir(cache):
        if f.startswith(("prepared-", "installed-")):
            os.unlink(f"{cache}/{f}")
    for kind in ("vmlinuz", "initrd"):
        os.rename(f"{packages}/{kind}", f"{path}.{kind}")
    # One file, without the image under it. Its name counts, so it comes last.
    run("qemu-img", "convert", "-O", "qcow2", part, path + ".part")
    os.unlink(part)
    os.rename(path + ".part", path + ".qcow2")
    print(f"the disk is ready: {os.path.getsize(path + '.qcow2') >> 20} MB", flush=True)
    return path


def first_kernel(image, to):
    """Takes the image's own kernel and initramfs out of it, to <to>.vmlinuz and <to>.initrd."""
    raw = f"{WORK}/image.raw"
    run("qemu-img", "convert", "-O", "raw", image, raw)
    root = f"{raw}?offset={262144 * 512}"  # the first partition; the image's version is fixed
    names = subprocess.run(["debugfs", "-R", "ls -p /boot", root], check=True, capture_output=True, text=True).stdout
    for kind, name in (("vmlinuz", "vmlinuz"), ("initrd", "initrd.img")):
        found = re.search(rf"/({name}-[^/]+)/", names)
        if not found:
            die(f"there is no {name} in the image")
        run("debugfs", "-R", f"dump /boot/{found.group(1)} {to}.{kind}", root, stderr=subprocess.DEVNULL)
    os.unlink(raw)


def copy_scripts(share):
    for part in ("guest", "tests"):
        shutil.copytree(f"{HERE}/{part}", f"{share}/{part}", dirs_exist_ok=True)
    os.chmod(f"{share}/guest/udhcpc.sh", 0o755)  # a program; the repository has it as a plain file
    os.makedirs(f"{share}/package", exist_ok=True)
    shutil.copy(f"{HERE}/../package/lib.sh", f"{share}/package/")  # its stand-in for GitHub


def make_share(package):
    """What the machine sees read only at /lab."""
    share = f"{WORK}/share"
    os.makedirs(share, exist_ok=True)
    copy_scripts(share)
    open(f"{share}/depends", "w").write(" ".join(depends()))
    if package:
        shutil.copy(package, f"{share}/segap.deb")
        # A release: this package, a newer one if it lies beside it, and the installer.
        os.makedirs(f"{share}/release", exist_ok=True)
        folder = os.path.dirname(os.path.abspath(package))
        for f in os.listdir(folder):
            if re.fullmatch(r"segap_.*_amd64\.deb|install\.sh", f):
                shutil.copy(f"{folder}/{f}", f"{share}/release/")
        if not os.path.exists(f"{share}/release/install.sh"):
            shutil.copy(f"{OPENWRT}/package/linux/install.sh", f"{share}/release/")
        if os.path.isdir(f"{folder}/tailscale"):  # the real one, for 17-tailscale
            shutil.copytree(f"{folder}/tailscale", f"{share}/tailscale", dirs_exist_ok=True)
    return share


def save_logs(m):
    """Everything that explains a failure, into the test's folder."""
    code, out = m.sh("bash /lab/guest/logs.sh | gzip | base64", 60)
    if code == 0 and out:
        run("tar", "-xzf", "-", "-C", m.folder, "--no-same-owner", input=base64.b64decode(out))


def installed(cache, base, package, share):
    """The prepared disk with SegAP's package in it, in place of an installation in every test. It is kept, for the next run
    with the same package."""
    with open(package, "rb") as f:
        path = f"{base.replace('prepared-', 'installed-')}-{hashlib.sha256(f.read()).hexdigest()[:12]}.qcow2"
    if os.path.exists(path):
        return path
    folder = f"{LOGS}/install"
    shutil.rmtree(folder, ignore_errors=True)
    disk = overlay(base + ".qcow2", "installed")
    m = Machine(disk, base, folder, share, cards())
    if not m.wait_boot():
        m.kill()
        die(m.no_start())
    code, out = m.sh("dpkg -i /lab/segap.deb 2>&1 && systemctl is-active segap && sync", 200)
    if code != 0:
        print(out)
        save_logs(m)
        m.kill()
        die(f"the package could not be installed (logs: {folder})")
    if not m.off():
        die("the machine didn't shut down after the installation")
    for f in os.listdir(cache):
        if f.startswith("installed-"):
            os.unlink(f"{cache}/{f}")
    shutil.copy(disk, path + ".part")
    os.rename(path + ".part", path)
    print("the package is installed", flush=True)
    return path


def header(name, key, default):
    m = re.search(rf"^# {key}: *(\S+)", open(f"{HERE}/tests/{name}.sh").read(), re.M)
    return m.group(1) if m else default


def test(name, disk, boot, share):
    """Runs one test on a fresh copy of the disk. A test that asks for a reset goes on with the next phase after it."""
    folder = f"{LOGS}/{name}"
    shutil.rmtree(folder, ignore_errors=True)
    limit, start = int(header(name, "limit", "300")), time.time()
    m = Machine(overlay(disk, "run"), boot, folder, share, cards(), header(name, "cables", "eth0").split(","))
    log = open(f"{folder}/output.txt", "ab")

    def show(data):
        log.write(data)
        log.flush()
        sys.stdout.write(data.decode(errors="replace"))
        sys.stdout.flush()

    why, phase = "", 1
    try:
        ready = m.wait_boot()
        end = time.time() + limit  # the first start doesn't count: how long it takes depends on the PC
        while True:
            left = int(end - time.time())
            if not ready or left <= 0:
                why = m.no_start() if not ready else f"it took more than {limit} seconds"
                break
            code, out = m.sh(f"STOP={os.environ.get('VM_STOP', '')} PHASE={phase} bash /lab/tests/{name}.sh", left, show)
            if code == "boot" and f"PHASE {phase + 1} FOLLOWS" in out:
                phase += 1
                continue
            if code == "boot":
                why = "the machine started anew by itself"
            elif code is None or code == 124:
                why = f"it took more than {limit} seconds"
            elif code != 0 or "\nFAIL " in "\n" + out:
                why = "see the lines with FAIL" if "\nFAIL " in "\n" + out else f"it ended with {code}"
            elif "\nPASS " not in "\n" + out:
                why = "it checked nothing"
            break
        code, out = m.sh("cd /var/tmp/lab/out 2>/dev/null && tar -cz . | base64", 60)  # what a test wants to keep: pictures, numbers
        if code == 0 and out:
            shutil.rmtree(f"{LOGS}/out/{name}", ignore_errors=True)
            os.makedirs(f"{LOGS}/out/{name}")
            run("tar", "-xzf", "-", "-C", f"{LOGS}/out/{name}", "--no-same-owner", input=base64.b64decode(out))
    except EOFError as e:
        why = str(e)
    if why:
        try:
            save_logs(m)
        except (EOFError, OSError, subprocess.CalledProcessError) as e:
            print(f"(no logs from inside: {e})")
    m.kill()
    log.close()
    print(f"{'FAIL' if why else 'PASS'} [{name}] {int(time.time() - start)} s" + (f": {why}; logs: {folder}" if why else ""), flush=True)
    if not why:
        shutil.rmtree(folder, ignore_errors=True)
    return not why


def serve(disk, boot, share):
    """Keeps one machine running and does what `vm.py sh` asks, for writing a test or looking for a fault. The scripts are
    copied again before every command, so that a change counts at once."""
    folder = f"{LOGS}/serve"
    shutil.rmtree(folder, ignore_errors=True)
    m = Machine(overlay(disk, "run"), boot, folder, share, cards())
    if not m.wait_boot():
        die(m.no_start())
    door = socket.socket(socket.AF_UNIX)
    door.bind(f"{WORK}/serve")
    door.listen()
    print("the machine is ready", flush=True)
    while True:
        s, _ = door.accept()
        with s:
            command = s.makefile("rb").read().decode()
            copy_scripts(share)

            def show(data):
                try:
                    s.sendall(data)
                except OSError:
                    pass  # nobody waits for it any more

            code, _ = m.sh(command, 600, show)
            if code == "boot":
                show(b"(the machine started anew)\n")
            show(f"[{code}]\n".encode())


def ask(command):
    s = socket.socket(socket.AF_UNIX)
    s.connect(f"{WORK}/serve")
    s.sendall(command.encode())
    s.shutdown(socket.SHUT_WR)
    while data := s.recv(65536):
        sys.stdout.buffer.write(data)
        sys.stdout.buffer.flush()


def main():
    if len(sys.argv) == 3 and sys.argv[1] == "sh":
        return ask(sys.argv[2])
    signal.signal(signal.SIGTERM, lambda *_: sys.exit("vm.py: the time for the whole run is over (VM_LIMIT)"))
    cache, what = sys.argv[1], sys.argv[2:]
    if not what:
        die(__doc__)
    every = sorted(f[:-3] for f in os.listdir(f"{HERE}/tests") if f.endswith(".sh"))
    os.makedirs(WORK, exist_ok=True)
    os.makedirs(LOGS, exist_ok=True)
    package = None if what[0] == "prepare" else what[0]
    if package and not os.path.isfile(package):
        die(f"there is no package {package}")
    if what[1:2] == ["serve"]:
        share = make_share(package)
        base = prepared(cache, share)
        return serve(base + ".qcow2" if what[2:] == ["bare"] else installed(cache, base, package, share), base, share)
    names = what[1:] or every
    for n in names:
        if package and n not in every:
            die(f"there is no test {n}. There are: " + " ".join(every))
    share = make_share(package)
    base = prepared(cache, share)
    if not package:
        return
    ready = None
    good = []
    for n in names:
        if header(n, "disk", "installed") == "bare":
            disk = base + ".qcow2"
        else:
            disk = ready = ready or installed(cache, base, package, share)
        print(f"---- {n}", flush=True)
        good.append(test(n, disk, base, share))
    bad = [n for n, ok in zip(names, good) if not ok]
    print(f"{len(names) - len(bad)} of {len(names)} tests passed" + (": FAILED " + " ".join(bad) if bad else ""), flush=True)
    sys.exit(1 if bad else 0)


if __name__ == "__main__":
    main()
