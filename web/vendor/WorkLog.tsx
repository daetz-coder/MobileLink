import React, { useLayoutEffect, useRef, type ComponentProps, type ReactNode } from "react";

export function WorkLogButton({
  label,
  trailing,
  ...buttonProps
}: ComponentProps<"button"> & { label: ReactNode; trailing: ReactNode }) {
  return (
    <button {...buttonProps} type="button">
      <span className="flex items-center">
        <span className="flex-1">{label}</span>
        {trailing}
      </span>
    </button>
  );
}

const LIVE_EDGE_PX = 4;

export function WorkLogDetails({
  children,
  followLive = false,
}: {
  children: ReactNode;
  followLive?: boolean;
}) {
  const scrollerRef = useRef<HTMLDivElement>(null);
  const atLiveEdgeRef = useRef(true);
  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    if (followLive && atLiveEdgeRef.current && scroller) {
      scroller.scrollTop = scroller.scrollHeight;
    }
  });
  return (
    <div
      className="flex"
      ref={scrollerRef}
      onScroll={(event) => {
        const { scrollHeight, scrollTop, clientHeight } = event.currentTarget;
        atLiveEdgeRef.current = scrollHeight - scrollTop - clientHeight <= LIVE_EDGE_PX;
      }}
      onClick={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
    >
      {children}
    </div>
  );
}
