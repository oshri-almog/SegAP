# The network map of the setup page (node; in WSL the one of Windows will do)
t_map() {
    local n; n=$(command -v node || command -v node.exe || echo "/mnt/c/Program Files/nodejs/node.exe")
    "$n" test/map/test_map.js
}
