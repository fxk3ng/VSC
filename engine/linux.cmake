# Linux: where the files go, and the packages. Included by CMakeLists.txt.
#
# VSC has a folder of its own, /usr/lib/vsc, with everything next to the program: the web UI,
# the browser plugins and the two helpers. It finds them from there, so the folder that the
# .tar.gz holds can be anywhere.
set(VSC_RUN "$<TARGET_FILE_DIR:VSCEngine>")
set(VSC_LINUX "${CMAKE_CURRENT_SOURCE_DIR}/../packaging/linux")

# The same next to the program in the build tree, so that it runs from there, too.
add_custom_target(VSCEngineFinalize ALL VERBATIM
    COMMAND ${CMAKE_COMMAND} -E rm -rf "${VSC_RUN}/webui" "${VSC_RUN}/extensions"
    COMMAND ${CMAKE_COMMAND} -E copy_directory "${VSC_WEBUI_DIST}" "${VSC_RUN}/webui"
    COMMAND ${CMAKE_COMMAND} -E copy_directory "${VSC_LINUX}/tray" "${VSC_RUN}/tray"
    COMMAND sh -c
    "SRC='${CMAKE_CURRENT_SOURCE_DIR}/..'; DST='${VSC_RUN}/extensions'; \
     for b in chrome firefox; do mkdir -p \"$DST/$b\"; cp \"$SRC/$b-extension/\"*.js* \"$DST/$b/\"; done; \
     cp \"$SRC/firefox-extension/\"*.png \"$DST/firefox/\"; \
     if [ -f \"$SRC/signed/firefox.xpi\" ]; then cp \"$SRC/signed/firefox.xpi\" \"$DST/\"; fi"
    COMMAND ${CMAKE_COMMAND} -E copy $<TARGET_FILE:vsc-output-guard> $<TARGET_FILE:vsc-plugin-check> "${VSC_RUN}"
    COMMAND ${CMAKE_COMMAND} -E copy "${VSC_LINUX}/icons/256.png" "${VSC_RUN}/vsc.png")
add_dependencies(VSCEngineFinalize VSCEngine vsc-output-guard vsc-plugin-check)

install(TARGETS VSCEngine vsc-output-guard vsc-plugin-check RUNTIME DESTINATION lib/vsc COMPONENT vsc)
install(DIRECTORY "${VSC_RUN}/webui" "${VSC_RUN}/extensions" "${VSC_LINUX}/tray" DESTINATION lib/vsc COMPONENT vsc)
install(FILES "${VSC_LINUX}/icons/256.png" DESTINATION lib/vsc COMPONENT vsc RENAME vsc.png)
install(PROGRAMS "${VSC_LINUX}/vsc" DESTINATION bin COMPONENT vsc)
install(FILES "${VSC_LINUX}/vsc.desktop" DESTINATION share/applications COMPONENT vsc)
foreach(size 512 256 128 64 48)
    install(FILES "${VSC_LINUX}/icons/${size}.png" DESTINATION share/icons/hicolor/${size}x${size}/apps COMPONENT vsc RENAME vsc.png)
endforeach()
install(FILES "${CMAKE_CURRENT_SOURCE_DIR}/../webui/public/licenses.txt" DESTINATION share/doc/vsc COMPONENT vsc RENAME copyright)

# ---- cpack: vsc_1.5.0_amd64.deb, vsc-1.5.0.x86_64.rpm, vsc-1.5.0-linux-x86_64.tar.gz ----
set(CPACK_PACKAGE_NAME vsc)
set(CPACK_PACKAGE_VERSION "${PROJECT_VERSION}")
set(CPACK_PACKAGE_VENDOR "VSC")
set(CPACK_PACKAGE_CONTACT "VSC <https://github.com/fxk3ng/VSC/issues>")
set(CPACK_PACKAGE_HOMEPAGE_URL "https://github.com/fxk3ng/VSC")
set(CPACK_PACKAGE_DESCRIPTION_SUMMARY "Sound control for the whole computer")
set(CPACK_PACKAGE_DESCRIPTION "All sound goes through VSC: EQ and headphone correction, loudspeaker and room
measurement, bass management and upmix, a volume for each app and browser tab,
and VST3 plugins. It works with PipeWire and needs no driver.")
set(CPACK_PACKAGING_INSTALL_PREFIX /usr)
set(CPACK_STRIP_FILES ON)
set(CPACK_GENERATOR DEB RPM TGZ)
set(CPACK_INSTALL_CMAKE_PROJECTS "${CMAKE_BINARY_DIR};${PROJECT_NAME};vsc;/")      # only our own part: JUCE wants to install itself, too
set(CPACK_PACKAGE_FILE_NAME "vsc-${PROJECT_VERSION}-linux-${CMAKE_SYSTEM_PROCESSOR}")

# The libraries that the program is linked with are found by themselves. WebKit is loaded while
# it runs, and without it the controls open in a browser.
set(CPACK_DEBIAN_FILE_NAME DEB-DEFAULT)
set(CPACK_DEBIAN_PACKAGE_SECTION sound)
set(CPACK_DEBIAN_PACKAGE_SHLIBDEPS ON)
set(CPACK_DEBIAN_PACKAGE_DEPENDS "pipewire (>= 0.3.65), wireplumber, libx11-6, libxext6, libxrandr2, libxinerama1, libxcursor1")
set(CPACK_DEBIAN_PACKAGE_RECOMMENDS "libwebkit2gtk-4.1-0 | libwebkit2gtk-4.0-37, pipewire-pulse")
set(CPACK_RPM_FILE_NAME RPM-DEFAULT)
set(CPACK_RPM_PACKAGE_LICENSE "AGPL-3.0-or-later")
set(CPACK_RPM_PACKAGE_GROUP "Applications/Multimedia")
set(CPACK_RPM_PACKAGE_REQUIRES "pipewire >= 0.3.65, wireplumber, libX11, libXext, libXrandr, libXinerama, libXcursor")
set(CPACK_RPM_SPEC_MORE_DEFINE "Recommends: webkit2gtk4.1, pipewire-pulseaudio")      # CMake before 3.31 has no setting for it
set(CPACK_RPM_EXCLUDE_FROM_AUTO_FILELIST_ADDITION /usr/lib /usr/share/applications /usr/share/icons /usr/share/icons/hicolor /usr/share/doc)
include(CPack)
