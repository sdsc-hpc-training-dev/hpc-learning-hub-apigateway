export class PersonalLearningPathResponseDto {
  id!: string;
  title!: string;
  goal!: string | null;
  revision!: number;
  description!: string | null;
  createdAt!: Date;
  updatedAt!: Date;
  items!: {
    materialId: string;
    material?: {
      id: string;
      title: string | null;
      description: string | null;
      iconKey?: string | null;
    };
    position: number;
  }[];
}
