#!/bin/sh
# Starts the real `pi-roam` as an ordinary user on a small system of its own, where /etc/pi and /opt/pi-light-kit really
# belong to root, and reports how each state of the kit's folder ends. No rights on the machine itself are needed: the
# system lives in user, mount, process and network namespaces, and is gone when this script ends.
#
#   unshare --map-root-user --map-auto --mount --pid --net --fork sh root-policy.sh <empty folder> <node_modules> <kit> <node> [<test>]
#
# With <test>, a file in the kit, it runs that as the user instead. The kit is then also where a Mac has it, below the
# folder of the device policy, in /home/user/kits, where the user owns it, and in /srv/kit for the test itself.
set -eu
root=$1 modules=$2 kit=$3 node=$4 test=${5:-}

ip link set lo up
mount -t tmpfs -o mode=755 tmpfs "$root"
cd "$root"
mkdir -p usr etc/pi proc dev tmp home/user opt srv/node_modules srv/bin
chmod 1777 tmp
mount --rbind /usr usr
for link in bin sbin lib lib64; do ln -s "usr/$link" "$link"; done
mount --rbind /dev dev
mount -t proc proc proc
mount --rbind "$modules" srv/node_modules
touch srv/bin/node && mount --bind "$node" srv/bin/node
printf 'root:x:0:0::/:/bin/sh\nuser:x:1000:1000::/home/user:/bin/sh\n' > etc/passwd
printf 'root:x:0:\nuser:x:1000:\n' > etc/group
cp -r "$kit" opt/pi-light-kit
chmod -R go-w,a+rX opt/pi-light-kit
if [ -n "$test" ]; then
  # In its skills: links that lead elsewhere, and a script that others may write.
  ln -s ../hosts/roam/approvals/waiting-calls.mjs opt/pi-light-kit/skills/leads-to-guards.mjs
  ln -s /home/user/away.cjs opt/pi-light-kit/skills/leads-away.cjs
  touch opt/pi-light-kit/skills/for-everyone.cjs home/user/away.cjs
  chmod 666 opt/pi-light-kit/skills/for-everyone.cjs
  mac='Library/Application Support/Pi/pi-light/kit-v1/pi-light-kit'
  mkdir -p "${mac%/*}"
  cp -a opt/pi-light-kit "$mac"
  cp -a opt/pi-light-kit srv/kit
  mkdir home/user/kits
  cp -a opt/pi-light-kit home/user/kits/pi-light-kit
  chown -R 1000:1000 home/user/kits
fi
echo '{ "plugins": { "sources": ["/opt/pi-light-kit"] } }' > etc/pi/pi.json
chown 1000:1000 home/user
mkdir old
pivot_root . old
umount -l /old

if [ -n "$test" ]; then
  mkdir /home/user/tmp
  chown 1000:1000 /home/user/tmp
  cd /srv/kit
  exec setpriv --reuid 1000 --regid 1000 --clear-groups env -i HOME=/home/user TMPDIR=/home/user/tmp PATH=/srv/bin:/usr/bin:/bin SHELL=/bin/sh \
    /srv/bin/node --disable-warning=ExperimentalWarning --import @earendil-works/pi-roam/v1/testing/register "$test"
fi

# Runs pi-roam as the user; a sign-in link is a secret, so it is cut off.
pi_roam() {
  setpriv --reuid 1000 --regid 1000 --clear-groups env -i HOME=/home/user PATH=/usr/bin:/bin SHELL=/bin/sh \
    /srv/bin/node /srv/node_modules/@earendil-works/pi-roam/dist/pi-roam.js "$@" > /tmp/out 2>&1 && code=0 || code=$?
  sed 's/#.*/#(link)/' /tmp/out
}
state() {
  echo "== $1"
  pi_roam start --port 8899 --host 127.0.0.1
  echo "start: $code"
}

cd /home/user
state 'root owns the kit'
pi_roam plugin list
pi_roam plugin off locbt.kit
echo "off: $code"
pi_roam stop

chown -R 1000:1000 /opt/pi-light-kit
state 'the user owns the kit'
pi_roam stop
chown -R 0:0 /opt/pi-light-kit

chmod 777 /opt
state 'others may write above the kit'
pi_roam stop
chmod 755 /opt

mv /opt/pi-light-kit /opt/away
state 'the kit is gone'
pi_roam stop
