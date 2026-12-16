export const vocabularyVersion = 'pilot-1';
export const vocabulary = {
  topics: {
    'hpc-basics': 'HPC basics',
    linux: 'Linux & Bash',
    python: 'Python',
    r: 'R programming',
    git: 'Git & GitHub',
    'batch-jobs': 'Slurm jobs',
    'gpu-computing': 'GPU computing',
    mpi: 'MPI & OpenMP',
    containers: 'Containers',
    parallel: 'Parallel computing',
    performance: 'Code performance',
    workflows: 'Scientific workflows',
    'data-analysis': 'Data analysis',
    visualization: 'Data visualization',
    bioinformatics: 'Bioinformatics',
    'machine-learning': 'Machine learning',
    'deep-learning': 'Deep learning',
    'generative-ai': 'Generative AI',
  },
  experience: {
    new: 'I’m new to supercomputing.',
    few: 'I’ve run a few jobs on a supercomputer.',
    regular: 'I use HPC regularly in my work.',
    expert: 'I’m an experienced HPC user.',
  },
  goals: {
    first: 'Run my first job',
    scale: 'Scale up my research',
    speed: 'Speed up my code',
    data: 'Work with larger datasets',
    ai: 'Try AI and machine learning',
    teach: 'Teach or support others',
    tools: 'Explore new tools',
    curious: 'I’m just curious',
  },
  resources: {
    expanse: 'Expanse',
    voyager: 'Voyager',
    other: 'Other HPC systems',
    cloud: 'Cloud platforms',
    personal: 'My own computer',
    none: 'None yet',
  },
  formats: {
    tutorials: 'Short tutorials',
    recordings: 'Recorded workshops',
    exercises: 'Hands-on exercises',
    live: 'Live training events',
    paths: 'Learning paths',
    guides: 'Written guides',
  },
} as const;
export type Group = keyof typeof vocabulary;
export type Choices = Partial<Record<Group, string[]>>;
export const groups = Object.keys(vocabulary) as Group[];
export function normalizeName(value: string): string {
  return value.normalize('NFC').replace(/ +/g, ' ').replace(/^ | $/g, '');
}
export function validName(name: string): boolean {
  const size = Array.from(name).length;
  return (
    size >= 3 &&
    size <= 50 &&
    name.split(' ').every((part) => /^\p{L}[\p{L}\p{M}]*$/u.test(part))
  );
}
