#!/bin/bash
# Double-click this on a Mac to start Ephoto.
cd "$(dirname "$0")" || exit 1
clear
if [ ! -f start.sh ]; then
  echo "Some of Ephoto's files are missing. Unpack the whole Ephoto folder, then open start.command inside it."
  status=1
else
  /bin/bash ./start.sh "$@"
  status=$?
fi
if [ $status -ne 0 ] && [ $status -lt 128 ]; then
  echo
  read -r -p "Press Return to close."
fi
exit $status
