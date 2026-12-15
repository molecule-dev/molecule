<script lang="ts">
  import QuizCard from '../QuizCard.svelte'
  import QuizCardExplanation from '../QuizCardExplanation.svelte'
  import QuizCardFooter from '../QuizCardFooter.svelte'
  import QuizCardHeader from '../QuizCardHeader.svelte'
  import QuizCardOptions from '../QuizCardOptions.svelte'
  import QuizCardProgress from '../QuizCardProgress.svelte'
  import QuizCardQuestion from '../QuizCardQuestion.svelte'
</script>

<QuizCard>
  <QuizCardHeader className="hdr-cls" dataMolId="qc-hdr">
    <QuizCardProgress className="prg-cls" dataMolId="qc-prg">1 / 5</QuizCardProgress>
  </QuizCardHeader>
  <QuizCardQuestion className="qst-cls" dataMolId="qc-qst">Question?</QuizCardQuestion>
  <QuizCardOptions className="opt-cls" dataMolId="qc-opt">Choice A</QuizCardOptions>
  <QuizCardExplanation className="exp-cls" dataMolId="qc-exp">Because.</QuizCardExplanation>
  <QuizCardFooter className="ftr-cls" dataMolId="qc-ftr">Next</QuizCardFooter>
</QuizCard>
