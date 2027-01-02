# Included by ESP-IDF at the project's level, before any component: a project's own components can pack a page of their own the way the
# setup page is packed (USING.md). SEGAP_PACK_PY: the packer. segap_pack_page(<html> <c file> <name>): <html> with parts.json beside it
# becomes <c file> with the compressed page <name>_gz, <name>_gz_size and its Content-Security-Policy <name>_csp; CMake runs again when they change.
# ESP-IDF first reads every component's CMakeLists.txt without this file: call it inside if(NOT CMAKE_BUILD_EARLY_EXPANSION).
set(SEGAP_PACK_PY "${CMAKE_CURRENT_LIST_DIR}/pack.py")
function(segap_pack_page html out name)
    if(CMAKE_BUILD_EARLY_EXPANSION)
        return()
    endif()
    idf_build_get_property(python PYTHON)
    execute_process(COMMAND ${python} "${SEGAP_PACK_PY}" "${html}" "${out}" "${name}" RESULT_VARIABLE failed)
    if(failed)
        message(FATAL_ERROR "pack.py failed for ${html}")
    endif()
    get_filename_component(folder "${html}" DIRECTORY)
    file(GLOB parts CONFIGURE_DEPENDS "${folder}/*")
    set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS "${SEGAP_PACK_PY}" ${parts})
endfunction()
