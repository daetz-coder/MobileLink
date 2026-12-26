# Sourced by Xcode and by Expo before its eager iOS release bundle.
export MOBILELINK_METRO_WORKERS="${MOBILELINK_METRO_WORKERS:-1}"
case " ${NODE_OPTIONS:-} " in
  *" --max-old-space-size="*|*" --max_old_space_size="*|*" --max-old-space-size "*|*" --max_old_space_size "*) ;;
  *) export NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--max-old-space-size=${MOBILELINK_NODE_HEAP_MB:-2048}" ;;
esac

# Expo 58 drops React Native's unconditional --reset-cache in CI mode.
# Keep the interactive Expo device picker outside Xcode unchanged.
if [ "${CONFIGURATION:-}" = Release ]; then
  export CI="${CI:-1}"
fi
