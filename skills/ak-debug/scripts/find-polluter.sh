#!/bin/bash
# Bisection script to find which test creates unwanted files/state
# Usage: ./find-polluter.sh <file_or_dir_to_check> <test_pattern>
# Example: ./find-polluter.sh 'packages/core/.git' './packages/core/src/*.test.ts'
# Exit codes: 0 no polluter, 1 polluter found, 2 the search could not run

set -e

if [ $# -ne 2 ]; then
  echo "Usage: $0 <file_to_check> <test_pattern>"
  echo "Example: $0 'packages/core/.git' './packages/core/src/*.test.ts'"
  exit 2
fi

POLLUTION_CHECK="$1"
TEST_PATTERN="$2"

echo "🔍 Searching for test that creates: $POLLUTION_CHECK"
echo "Test pattern: $TEST_PATTERN"
echo ""

if [ -e "$POLLUTION_CHECK" ]; then
  echo "Error: $POLLUTION_CHECK already exists, so no test can be blamed for it." >&2
  echo "Move it away or check a more specific path, then run again." >&2
  exit 2
fi

# Get list of test files
TEST_FILES=$(find . -path "$TEST_PATTERN" | sort)
if [ -z "$TEST_FILES" ]; then
  echo "Error: no file matches '$TEST_PATTERN', so nothing was tested." >&2
  echo "Use a find -path pattern that starts with './', such as './src/*.test.ts'." >&2
  exit 2
fi
TOTAL=$(echo "$TEST_FILES" | wc -l | tr -d ' ')

echo "Found $TOTAL test files"
echo ""

COUNT=0
FAILED=0
# Split on newlines only and skip globbing, so paths such as 'my dir/[id].test.ts' stay whole
IFS=$'\n'
set -f
for TEST_FILE in $TEST_FILES; do
  COUNT=$((COUNT + 1))

  echo "[$COUNT/$TOTAL] Testing: $TEST_FILE"

  # Run the test
  npm test "$TEST_FILE" > /dev/null 2>&1 || FAILED=$((FAILED + 1))

  # Check if pollution appeared
  if [ -e "$POLLUTION_CHECK" ]; then
    echo ""
    echo "🎯 FOUND POLLUTER!"
    echo "   Test: $TEST_FILE"
    echo "   Created: $POLLUTION_CHECK"
    echo ""
    echo "Pollution details:"
    ls -la "$POLLUTION_CHECK"
    echo ""
    echo "To investigate:"
    echo "  npm test $TEST_FILE    # Run just this test"
    echo "  cat $TEST_FILE         # Review test code"
    exit 1
  fi
done

if [ "$FAILED" -eq "$COUNT" ]; then
  echo "Error: npm test failed for every file, so the search proves nothing." >&2
  echo "Run one by hand to see why: npm test <file>" >&2
  exit 2
fi
if [ "$FAILED" -gt 0 ]; then
  echo "Warning: npm test failed for $FAILED of $COUNT files; they may not have run." >&2
fi

echo ""
echo "✅ No polluter found - all tests clean!"
exit 0
