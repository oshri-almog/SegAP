# Run by PlatformIO for library.json. SegAP's sources are built as ESP-IDF components (examples/arduino/CMakeLists.txt), never as a
# PlatformIO library; without ESP-IDF in the build this stops it with the reason instead of a page of errors.
import sys

Import("env")  # noqa: F821

if "espidf" not in env.get("PIOFRAMEWORK", []):  # noqa: F821
    sys.stderr.write("\nSegAP needs 'framework = arduino, espidf' in platformio.ini. With 'arduino' alone its settings and the "
                     "hotspot's protection are missing: see SegAP's examples/arduino/README.md\n\n")
    env.Exit(1)  # noqa: F821
