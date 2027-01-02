# An ESP-NOW sensor and switch for tests, and an example of one (README.md). For ESP32, ESP32-S3, ESP32-C6, ...: idf.py set-target <chip>
cmake_minimum_required(VERSION 3.16)
set(PROJECT_VER "0.4.0")
set(COMPONENTS main)
include($ENV{IDF_PATH}/tools/cmake/project.cmake)
project(now_sender)
