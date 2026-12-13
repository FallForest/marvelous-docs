import { useId, useState } from 'react'
import type { AiQuiz } from '../../lib/ai/quiz'
import '../../styles/ai-study-quiz.css'

/** One letter per allowed choice; the parser never admits more than five. */
const CHOICE_LABELS = ['A', 'B', 'C', 'D', 'E'] as const

/**
 * One inline multiple-choice practice card.
 *
 * Everything model-authored is rendered as a React text node: the question,
 * every choice and the explanation are never parsed as Markdown or HTML. The
 * answer is only painted after the reader presses 检查答案, and 再试一次 resets
 * local UI state only — this component has no network or submission path.
 *
 * Native radios inside a labelled fieldset give the options their real group
 * semantics and keyboard behaviour; the custom surface only paints them.
 */
export default function AiStudyQuiz({ quiz }: { quiz: AiQuiz }) {
  const questionId = useId()
  const groupName = useId()
  const [selected, setSelected] = useState<number | null>(null)
  const [checked, setChecked] = useState(false)

  const correctChoice = quiz.choices[quiz.answer] ?? ''
  const isCorrect = selected === quiz.answer

  const checkAnswer = () => {
    if (selected !== null) setChecked(true)
  }

  const tryAgain = () => {
    setSelected(null)
    setChecked(false)
  }

  return <section className="ai-quiz" aria-labelledby={questionId}>
    <p className="ai-quiz-kicker">随堂练习</p>
    <fieldset className="ai-quiz-fieldset" disabled={checked}>
      <legend className="ai-quiz-question" id={questionId}>{quiz.question}</legend>
      <div className="ai-quiz-options">
        {quiz.choices.map((choice, index) => {
          // After checking, mark the right option and the reader's wrong pick.
          // Before checking, no state attribute exists, so nothing spoils.
          const state = checked
            ? index === quiz.answer ? 'correct' : index === selected ? 'wrong' : undefined
            : undefined
          return <label key={index} className="ai-quiz-choice" data-state={state}>
            <input
              type="radio"
              name={groupName}
              value={index}
              checked={selected === index}
              onChange={() => setSelected(index)}
            />
            <span className="ai-quiz-choice-letter" aria-hidden="true">{CHOICE_LABELS[index]}</span>
            <span className="ai-quiz-choice-text">{choice}</span>
          </label>
        })}
      </div>
    </fieldset>

    <div className="ai-quiz-actions">
      {checked
        ? <button type="button" className="ai-quiz-button ai-quiz-retry" onClick={tryAgain}>再试一次</button>
        : <button
            type="button"
            className="ai-quiz-button ai-quiz-check"
            onClick={checkAnswer}
            disabled={selected === null}
          >检查答案</button>}
    </div>

    <div className="ai-quiz-feedback" role="status" aria-live="polite" aria-atomic="true">
      {checked ? <div className={'ai-quiz-result ' + (isCorrect ? 'is-correct' : 'is-wrong')}>
        <p className="ai-quiz-verdict">{isCorrect ? '回答正确' : '回答不正确'}</p>
        <p className="ai-quiz-answer">
          <span className="ai-quiz-answer-label">正确答案</span>
          <span className="ai-quiz-answer-value">{CHOICE_LABELS[quiz.answer]}. {correctChoice}</span>
        </p>
        <p className="ai-quiz-explanation">{quiz.explanation}</p>
      </div> : null}
    </div>
  </section>
}