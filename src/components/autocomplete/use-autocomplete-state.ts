import {
  useReducer,
  useEffect,
  useRef,
  useMemo,
} from 'react';
import {fuzzyFilter, fuzzyMatch, collapseIndices} from '../../fuzzy.js';
import type {
  Option,
  FuzzyMatch,
  OptionsSource,
  AsyncOptionsProvider,
} from '../../types.js';
import {previousGraphemeOffset, nextGraphemeOffset} from './text.js';

// --- State ---
export type AutocompleteState = {
  inputValue: string;
  cursorOffset: number;
  isOpen: boolean;
  filteredOptions: FuzzyMatch[];
  // The inputValue that filteredOptions were computed for. While a filter is
  // debouncing or an async fetch is loading, this lags inputValue and the list
  // belongs to an older query, so Enter/Tab must not commit from it.
  filteredFor: string | null;
  focusedIndex: number;
  visibleFromIndex: number;
  visibleToIndex: number;
  selectedValue: string | null;
  selectedOption: Option | null;
  isLoading: boolean;
  error: Error | null;
  // Set by SELECT/ACCEPT so the filtering effect skips the programmatic
  // inputValue change and does not re-fetch (or spuriously error) after a pick.
  skipFilter: boolean;
};

// --- Actions ---
export type AutocompleteAction =
	| {type: 'INSERT_TEXT'; text: string}
	| {type: 'DELETE_BACKWARD'}
	| {type: 'DELETE_FORWARD'}
	| {type: 'MOVE_CURSOR_LEFT'}
	| {type: 'MOVE_CURSOR_RIGHT'}
	| {type: 'MOVE_CURSOR_START'}
	| {type: 'MOVE_CURSOR_END'}
	| {type: 'FOCUS_NEXT'}
	| {type: 'FOCUS_PREV'}
	| {type: 'SELECT'; value: string; label: string}
	| {type: 'ACCEPT'}
	| {type: 'CLOSE'}
	| {type: 'SET_FILTERED'; options: FuzzyMatch[]; query?: string}
	| {type: 'SET_LOADING'; isLoading: boolean}
	| {type: 'SET_ERROR'; error: Error};

// The focused option, or undefined when the dropdown is closed or the list is
// stale (computed for a different query than the current input).
export function getFocusedOption(state: AutocompleteState): FuzzyMatch | undefined {
  return state.isOpen && state.filteredFor === state.inputValue
    ? state.filteredOptions[state.focusedIndex]
    : undefined;
}

function clampVisible({
  focusedIndex,
  visibleFromIndex,
  visibleToIndex,
  visibleCount,
  totalCount,
}: {
  focusedIndex: number;
  visibleFromIndex: number;
  visibleToIndex: number;
  visibleCount: number;
  totalCount: number;
}): {visibleFromIndex: number; visibleToIndex: number} {
  if (totalCount <= visibleCount) {
    return {visibleFromIndex: 0, visibleToIndex: totalCount};
  }

  let from = visibleFromIndex;
  // Establish a full-height window. The initial/reset window is [0, 0]; without
  // this, the branch below would compute from = to - visibleCount = -2 on first
  // open, and slice() with a negative start rendered zero options under a
  // "N more" indicator.
  let to =
    visibleToIndex - visibleFromIndex === visibleCount
      ? visibleToIndex
      : from + visibleCount;

  if (focusedIndex < from) {
    from = focusedIndex;
    to = from + visibleCount;
  } else if (focusedIndex >= to) {
    to = focusedIndex + 1;
    from = to - visibleCount;
  }

  // Keep the window within bounds regardless of the entry state.
  if (from < 0) {
    from = 0;
    to = visibleCount;
  }

  if (to > totalCount) {
    to = totalCount;
    from = totalCount - visibleCount;
  }

  return {visibleFromIndex: from, visibleToIndex: to};
}

export function createReducer(visibleOptionCount: number) {
  return function (
    state: AutocompleteState,
    action: AutocompleteAction,
  ): AutocompleteState {
    switch (action.type) {
      case 'INSERT_TEXT': {
        const before = state.inputValue.slice(0, state.cursorOffset);
        const after = state.inputValue.slice(state.cursorOffset);
        const newValue = before + action.text + after;
        return {
          ...state,
          inputValue: newValue,
          // action.text is inserted whole, so advancing by its full code-unit
          // length keeps the cursor on a grapheme boundary. (Caveat: if the
          // inserted text combines with the following character — regional
          // indicators, combining marks — the offset can momentarily land
          // mid-cluster; it self-heals on the next grapheme-aware move and is
          // not corrected here.)
          cursorOffset: state.cursorOffset + action.text.length,
          isOpen: true,
          focusedIndex: 0,
          selectedValue: null,
          selectedOption: null,
          error: null,
          skipFilter: false,
        };
      }

      case 'DELETE_BACKWARD': {
        if (state.cursorOffset === 0) {
          return state;
        }

        const start = previousGraphemeOffset(state.inputValue, state.cursorOffset);
        const before = state.inputValue.slice(0, start);
        const after = state.inputValue.slice(state.cursorOffset);
        const newValue = before + after;
        const willClose = newValue.length === 0;
        return {
          ...state,
          inputValue: newValue,
          cursorOffset: start,
          isOpen: !willClose,
          focusedIndex: 0,
          selectedValue: null,
          selectedOption: null,
          error: null,
          skipFilter: false,
          visibleFromIndex: willClose ? 0 : state.visibleFromIndex,
          visibleToIndex: willClose ? 0 : state.visibleToIndex,
        };
      }

      case 'DELETE_FORWARD': {
        if (state.cursorOffset >= state.inputValue.length) {
          return state;
        }

        const end = nextGraphemeOffset(state.inputValue, state.cursorOffset);
        const before = state.inputValue.slice(0, state.cursorOffset);
        const after = state.inputValue.slice(end);
        const newValue = before + after;
        const willClose = newValue.length === 0;
        return {
          ...state,
          inputValue: newValue,
          isOpen: !willClose,
          focusedIndex: 0,
          selectedValue: null,
          selectedOption: null,
          error: null,
          skipFilter: false,
          visibleFromIndex: willClose ? 0 : state.visibleFromIndex,
          visibleToIndex: willClose ? 0 : state.visibleToIndex,
        };
      }

      case 'MOVE_CURSOR_LEFT': {
        if (state.cursorOffset === 0) {
          return state;
        }

        return {
          ...state,
          cursorOffset: previousGraphemeOffset(state.inputValue, state.cursorOffset),
        };
      }

      case 'MOVE_CURSOR_RIGHT': {
        if (state.cursorOffset >= state.inputValue.length) {
          return state;
        }

        return {
          ...state,
          cursorOffset: nextGraphemeOffset(state.inputValue, state.cursorOffset),
        };
      }

      case 'MOVE_CURSOR_START': {
        return {...state, cursorOffset: 0};
      }

      case 'MOVE_CURSOR_END': {
        return {...state, cursorOffset: state.inputValue.length};
      }

      case 'FOCUS_NEXT': {
        if (!state.isOpen || state.filteredOptions.length === 0) {
          return state;
        }

        const next = Math.min(
          state.focusedIndex + 1,
          state.filteredOptions.length - 1,
        );
        const {visibleFromIndex, visibleToIndex} = clampVisible({
          focusedIndex: next,
          visibleFromIndex: state.visibleFromIndex,
          visibleToIndex: state.visibleToIndex,
          visibleCount: visibleOptionCount,
          totalCount: state.filteredOptions.length,
        });
        return {
          ...state,
          focusedIndex: next,
          visibleFromIndex,
          visibleToIndex,
        };
      }

      case 'FOCUS_PREV': {
        if (!state.isOpen || state.filteredOptions.length === 0) {
          return state;
        }

        const previous = Math.max(state.focusedIndex - 1, 0);
        const {visibleFromIndex, visibleToIndex} = clampVisible({
          focusedIndex: previous,
          visibleFromIndex: state.visibleFromIndex,
          visibleToIndex: state.visibleToIndex,
          visibleCount: visibleOptionCount,
          totalCount: state.filteredOptions.length,
        });
        return {
          ...state,
          focusedIndex: previous,
          visibleFromIndex,
          visibleToIndex,
        };
      }

      case 'SELECT': {
        return {
          ...state,
          selectedValue: action.value,
          selectedOption: {value: action.value, label: action.label},
          isOpen: false,
          inputValue: action.label,
          cursorOffset: action.label.length,
          focusedIndex: 0,
          skipFilter: true,
          // Clear any pending loading/error state from a fetch that was in
          // flight at pick time (that fetch is invalidated in the effect).
          isLoading: false,
          error: null,
        };
      }

      case 'ACCEPT': {
        const focused = getFocusedOption(state);
        if (!focused) {
          return state;
        }

        const {label} = focused.option;
        return {
          ...state,
          inputValue: label,
          // The list is deliberately kept for the accepted label (filtering is
          // skipped), so it stays current and a following Enter can commit.
          filteredFor: label,
          cursorOffset: label.length,
          isOpen: true,
          // Keep focus on the accepted option. Filtering is skipped below, so
          // the list is unchanged; resetting to 0 would make a following Enter
          // select a different option than the one now shown in the input.
          selectedValue: null,
          selectedOption: null,
          skipFilter: true,
          // Clear any pending loading/error state from a fetch that was in
          // flight at accept time (that fetch is invalidated in the effect).
          // Matters more than for SELECT because the dropdown stays open.
          isLoading: false,
          error: null,
        };
      }

      case 'CLOSE': {
        return {
          ...state,
          isOpen: false,
          inputValue: '',
          cursorOffset: 0,
          focusedIndex: 0,
          selectedValue: null,
          selectedOption: null,
        };
      }

      case 'SET_FILTERED': {
        const total = action.options.length;
        const clampedFocus = total === 0 ? 0 : Math.min(state.focusedIndex, total - 1);
        const {visibleFromIndex, visibleToIndex} = clampVisible({
          focusedIndex: clampedFocus,
          visibleFromIndex: state.visibleFromIndex,
          visibleToIndex: state.visibleToIndex,
          visibleCount: visibleOptionCount,
          totalCount: total,
        });
        return {
          ...state,
          filteredOptions: action.options,
          // Callers that omit query (headless/plain JS) mean the current input.
          filteredFor: action.query ?? state.inputValue,
          focusedIndex: clampedFocus,
          visibleFromIndex,
          visibleToIndex,
          isLoading: false,
        };
      }

      case 'SET_LOADING': {
        return {...state, isLoading: action.isLoading};
      }

      case 'SET_ERROR': {
        return {
          ...state,
          error: action.error,
          isLoading: false,
        };
      }
    }

    // Unknown action types (e.g. from untyped callers) leave state unchanged.
    return state;
  };
}

export type UseAutocompleteStateOptions = {
  options: OptionsSource;
  defaultValue?: string;
  visibleOptionCount?: number;
  debounceMs?: number | undefined;
  onChange?: ((value: string) => void) | undefined;
  onSelect?: ((value: string, option?: Option) => void) | undefined;
  onError?: ((error: Error) => void) | undefined;
};

export function useAutocompleteState(options_: UseAutocompleteStateOptions) {
  const {
    options,
    defaultValue = '',
    visibleOptionCount = 5,
    debounceMs,
    onChange,
    onSelect,
    onError,
  } = options_;

  const isAsync = typeof options === 'function';
  const effectiveDebounce = debounceMs ?? (isAsync ? 150 : 0);

  const initialState: AutocompleteState = {
    inputValue: defaultValue,
    cursorOffset: defaultValue.length,
    isOpen: false,
    filteredOptions: [],
    filteredFor: null,
    focusedIndex: 0,
    visibleFromIndex: 0,
    visibleToIndex: 0,
    selectedValue: null,
    selectedOption: null,
    isLoading: false,
    error: null,
    skipFilter: false,
  };

  const reducer = useMemo(
    () => createReducer(visibleOptionCount),
    [visibleOptionCount],
  );

  const [state, dispatch] = useReducer(reducer, initialState);

  // Track onChange/onSelect/onError with refs to avoid stale closures
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  // Previous inputValue for change detection
  const previousInputRef = useRef(state.inputValue);
  const previousSelectedRef = useRef(state.selectedValue);
  const previousErrorRef = useRef(state.error);

  useEffect(() => {
    if (state.inputValue === previousInputRef.current) {
      return;
    }

    previousInputRef.current = state.inputValue;
    onChangeRef.current?.(state.inputValue);
  }, [state.inputValue]);

  useEffect(() => {
    if (
      state.selectedValue !== null &&
      state.selectedValue !== previousSelectedRef.current
    ) {
      previousSelectedRef.current = state.selectedValue;
      onSelectRef.current?.(
        state.selectedValue,
        state.selectedOption ?? undefined,
      );
    } else if (state.selectedValue === null) {
      previousSelectedRef.current = null;
    }
  }, [state.selectedValue, state.selectedOption]);

  useEffect(() => {
    if (state.error === null || state.error === previousErrorRef.current) {
      return;
    }

    previousErrorRef.current = state.error;
    onErrorRef.current?.(state.error);
  }, [state.error]);

  // Stabilize options reference so inline array literals don't cause infinite re-renders.
  // For arrays, do a shallow JSON comparison; for functions, compare by reference.
  const optionsRef = useRef(options);
  const isOptionsChanged = isAsync
    ? options !== optionsRef.current
    : JSON.stringify(options) !== JSON.stringify(optionsRef.current);
  if (isOptionsChanged) {
    optionsRef.current = options;
  }

  const stableOptions = optionsRef.current;

  // Filtering logic with debounce and async support
  const requestCounterRef = useRef(0);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    // SELECT/ACCEPT set inputValue programmatically; don't re-filter (which
    // would fire a redundant async fetch and, if it rejects, a spurious error).
    // Also bump the request counter so any fetch already in flight at pick time
    // is discarded when it settles (its stale result can't overwrite the picked
    // value, and a rejection can't surface a spurious error).
    if (state.skipFilter) {
      requestCounterRef.current++;
      return;
    }

    if (debounceTimerRef.current !== null) {
      clearTimeout(debounceTimerRef.current);
    }

    const doFilter = () => {
      if (isAsync) {
        // Async provider: the provider is responsible for filtering.
        // We only run fuzzyMatch on the results for highlight data, not for filtering/sorting.
        const counter = ++requestCounterRef.current;
        dispatch({type: 'SET_LOADING', isLoading: true});
        (stableOptions as AsyncOptionsProvider)(state.inputValue).then(
          result => {
            if (counter !== requestCounterRef.current) {
              return;
            }

            const matches: FuzzyMatch[] = result.map(option => {
              const match = state.inputValue.length > 0
                ? fuzzyMatch(state.inputValue, option.label)
                : null;
              return {
                option,
                score: match?.score ?? 1,
                matchRanges: match ? collapseIndices(match.matchedIndices) : [],
              };
            });
            dispatch({type: 'SET_FILTERED', options: matches, query: state.inputValue});
          },
          (error_: unknown) => {
            if (counter !== requestCounterRef.current) {
              return;
            }

            const error = error_ instanceof Error ? error_ : new Error(String(error_));
            dispatch({type: 'SET_ERROR', error});
          },
        );
      } else {
        const filtered = fuzzyFilter(state.inputValue, stableOptions as Option[]);
        dispatch({type: 'SET_FILTERED', options: filtered, query: state.inputValue});
      }
    };

    if (effectiveDebounce > 0) {
      debounceTimerRef.current = setTimeout(doFilter, effectiveDebounce);
    } else {
      doFilter();
    }

    return () => {
      if (debounceTimerRef.current !== null) {
        clearTimeout(debounceTimerRef.current);
      }
    };
  }, [state.inputValue, state.skipFilter, stableOptions, isAsync, effectiveDebounce]);

  return {state, dispatch};
}
