cmake_minimum_required(VERSION 3.20)
project(airdesk_mach_encoder LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

if(MSVC)
  set(CMAKE_MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>")
endif()

add_executable(airdesk-mach-encoder
  src/main.cpp
  src/pipe_transport.cpp
  src/capture_dxgi.cpp
  src/csc_d3d11.cpp
  src/encoder_mf.cpp
)

target_compile_definitions(airdesk-mach-encoder PRIVATE
  WIN32_LEAN_AND_MEAN
  NOMINMAX
  UNICODE
  _UNICODE
)

if(MSVC)
  target_compile_options(airdesk-mach-encoder PRIVATE /W3 /EHsc /O2)
endif()

target_link_libraries(airdesk-mach-encoder PRIVATE
  d3d11.lib
  dxgi.lib
  mfplat.lib
  mfuuid.lib
  mfreadwrite.lib
  strmiids.lib
  ole32.lib
  oleaut32.lib
  advapi32.lib
  gdi32.lib
  user32.lib
)
