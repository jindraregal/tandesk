export DISPLAY=:1
export http_proxy=http://127.0.0.1:3128 https_proxy=http://127.0.0.1:3128
export HTTP_PROXY=$http_proxy HTTPS_PROXY=$https_proxy
export no_proxy=localhost,127.0.0.1,::1 NO_PROXY=localhost,127.0.0.1,::1
export XAUTHORITY="$HOME/.Xauthority"
# Group-writable by default, so files in ~/Shared can be changed from the screen too.
umask 002
