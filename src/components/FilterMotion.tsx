/**
 * Press and entrance motion for the Home / Library / Search filter chips.
 * Decorative: skipped when the system asks for reduced motion.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { AccessibilityInfo, Pressable, type StyleProp, type ViewStyle } from 'react-native';
import Animated, {
  Easing,
  interpolateColor,
  type SharedValue,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from 'react-native-reanimated';

import { colors, fontSize, radius } from '@/theme';

const ENTER_MS = 200;

function pressScale(scale: SharedValue<number>, down: boolean, reduce: boolean) {
  if (reduce) {
    scale.value = 1;
    return;
  }
  scale.value = down
    ? withTiming(0.95, { duration: 90, easing: Easing.out(Easing.cubic) })
    : withSpring(1, { damping: 16, stiffness: 340 });
}

export function useReduceMotion(): boolean {
  const [reduce, setReduce] = useState(false);
  useEffect(() => {
    let live = true;
    AccessibilityInfo.isReduceMotionEnabled()
      .then((on) => {
        if (live) setReduce(on);
      })
      .catch(() => {});
    const sub = AccessibilityInfo.addEventListener('reduceMotionChanged', setReduce);
    return () => {
      live = false;
      sub.remove();
    };
  }, []);
  return reduce;
}

export function FilterChip({
  label,
  active,
  onPress,
  onLayoutX,
  leading,
  maxWidth,
  size = 'md',
  idleTextColor,
  activeTextColor,
}: {
  label: string;
  active: boolean;
  onPress: () => void;
  onLayoutX?: (x: number) => void;
  leading?: ReactNode;
  maxWidth?: number;
  size?: 'sm' | 'md';
  idleTextColor?: string;
  activeTextColor?: string;
}) {
  const reduce = useReduceMotion();
  const scale = useSharedValue(1);
  const on = useSharedValue(active ? 1 : 0);
  const idleBg = colors.cardHighlight;
  const activeBg = colors.accent;
  const idleFg = idleTextColor ?? colors.text;
  const activeFg = activeTextColor ?? colors.onAccent;

  useEffect(() => {
    on.value = withTiming(active ? 1 : 0, {
      duration: reduce ? 0 : 180,
      easing: Easing.out(Easing.cubic),
    });
  }, [active, on, reduce]);

  const face = useAnimatedStyle(() => ({
    transform: [{ scale: scale.value }],
    backgroundColor: interpolateColor(on.value, [0, 1], [idleBg, activeBg]),
  }));
  const labelStyle = useAnimatedStyle(() => ({
    color: interpolateColor(on.value, [0, 1], [idleFg, activeFg]),
  }));

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: active }}
      collapsable={false}
      hitSlop={8}
      onPress={onPress}
      onPressIn={() => pressScale(scale, true, reduce)}
      onPressOut={() => pressScale(scale, false, reduce)}
      onLayout={(e) => onLayoutX?.(e.nativeEvent.layout.x)}
    >
      <Animated.View
        pointerEvents="none"
        style={[
          {
            flexDirection: 'row',
            alignItems: 'center',
            gap: size === 'sm' ? 6 : 8,
            paddingVertical: size === 'sm' ? 5 : 7,
            paddingHorizontal: size === 'sm' ? 12 : 14,
            borderRadius: radius.pill,
            maxWidth,
          },
          face,
        ]}
      >
        {leading}
        <Animated.Text
          pointerEvents="none"
          numberOfLines={1}
          style={[
            {
              fontSize: size === 'sm' ? fontSize.xs : fontSize.sm,
              fontWeight: '600',
              flexShrink: 1,
            },
            labelStyle,
          ]}
        >
          {label}
        </Animated.Text>
      </Animated.View>
    </Pressable>
  );
}

/** Fade and a short rise when the filter key changes. Does not remount children. */
export function FilterFade({
  filterKey,
  children,
  style,
}: {
  filterKey: string;
  children: ReactNode;
  style?: StyleProp<ViewStyle>;
}) {
  const reduce = useReduceMotion();
  const opacity = useSharedValue(1);
  const shift = useSharedValue(0);
  const first = useRef(true);

  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    if (reduce) {
      opacity.value = 1;
      shift.value = 0;
      return;
    }
    opacity.value = 0;
    shift.value = 10;
    opacity.value = withTiming(1, { duration: ENTER_MS, easing: Easing.out(Easing.cubic) });
    shift.value = withTiming(0, { duration: ENTER_MS, easing: Easing.out(Easing.cubic) });
  }, [filterKey, opacity, reduce, shift]);

  const anim = useAnimatedStyle(() => ({
    opacity: opacity.value,
    transform: [{ translateY: shift.value }],
  }));

  return <Animated.View style={[style, anim]}>{children}</Animated.View>;
}
