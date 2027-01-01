cmake_minimum_required(VERSION 3.22.1)
project(foomini_usb LANGUAGES CXX)

add_library(foomini_usb SHARED usb_audio_engine.cpp)

find_library(log-lib log)
target_link_libraries(foomini_usb ${log-lib})
